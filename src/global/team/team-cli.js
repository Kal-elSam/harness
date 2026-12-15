import { buildAiTeam } from '../intelligence/model-intelligence.js';
import { readRoutingInputCache, hydrateRoutingRegistry } from './routing-input-cache.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy, readTeamReform, unannouncedReform, reformNoticeLine, markReformAnnounced } from './project-strategy-store.js';
import { reapprovalSeats, tierReapprovalDocument, ROLE_REGISTRY, formatReapprovalNotice } from '../intelligence/role-registry.js';
import { currentTeamPhase } from './project-strategy.js';
import { isCapabilityAcknowledged, isStandardSeat } from '../intelligence/role-aptitude-selection.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';
import { CAPABILITY_PREFIX } from './setup-operations.js';
import { quotaPressure } from '../intelligence/quota-pacing.js';
import { createConversationOperations, ConversationOperationError } from './operations.js';
import { resolveActiveHost, hostAllowsProvider } from '../hosts/active-host.js';
import { readTeamRoute } from './routing-input-cache.js';
import { explainTeamDecision } from './team-decision.js';
import { formatProposalEvidence } from './project-proposal.js';
import { seatCompositionOf, forecastView, reconcileProposal, sanitizeReason } from './seat-composition.js';
import { formatPreflight } from './preflight.js';
import { catalogRowBillingGate } from '../intelligence/billing-policy.js';
import { approvalLine } from './official-team-approval.js';

export { sanitizeReason };

const statusOf = strategy => ({ suggested: 'draft', active: 'approved' }[strategy?.status] ?? strategy?.status ?? 'none');
const rowsOf = strategy => [
  ...(strategy?.bootstrapAnalyst ? [{ role: 'Project Analyst', model: strategy.bootstrapAnalyst }] : []),
  // Legacy assigned orchestrators remain readable, but new strategies are host-owned.
  ...(strategy?.orchestrator?.source === 'host' ? [] : strategy?.orchestrator ? [{ role: 'Orchestrator', model: strategy.orchestrator }] : []),
  ...(strategy?.projectTeam ?? [])
].map(entry => {
  const { role, model, assignmentState, reason } = entry;
  const manual = isCapabilityAcknowledged(entry);
  const gap = entry.evidenceGap?.capability ? entry.evidenceGap : null;
  const unmeasured = gap?.kind === 'unmeasured';
  const standard = isStandardSeat(entry) ? entry.standard : null;
  return { role, model: model?.displayName ?? model?.modelId ?? '-', provider: model?.adapterId ?? '-',
    status: statusOf(strategy) + (assignmentState === 'degraded' ? ' (degraded)' : '') + (manual ? ' (capability unverified, manual)' : '') + (gap ? (unmeasured ? ` (unmeasured: ${gap.capability})` : ` (evidence gap: ${gap.capability})`) : '') + (standard ? ' (standard, provisional)' : ''),
    ...(standard ? { standard: { version: standard.version, generatedAt: standard.generatedAt } } : {}),
    ...(gap ? { evidenceGap: { capability: gap.capability, ...(gap.kind ? { kind: gap.kind } : {}), reason: sanitizeReason(gap.reason ?? '') } } : {}),
    ...(manual ? { capability: 'unverified', assignmentSource: 'override' } : {}),
    ...(assignmentState === 'blocked' && reason ? { blockedReason: sanitizeReason(reason) } : {}) };
});

const orchestratorLine = strategy => {
  const orchestrator = strategy?.orchestrator;
  if (orchestrator?.source === 'host') return `Orchestrator: your current session model (HOST, ${orchestrator.model ?? 'as selected in your session'})`;
  if (orchestrator) return `Orchestrator: your current session model (HOST, as selected in your session); this team still lists an assigned ${orchestrator.displayName ?? orchestrator.modelId ?? 'model'} from an older analysis, run kairo team analyze to refresh it`;
  return 'Orchestrator: your current session model (HOST, as selected in your session)';
};

function table(rows) {
  const cells = [['Role', 'Model', 'Provider', 'Status'], ...rows.map(r => [r.role, r.model, r.provider, r.status + stateSuffix(r)])];
  const widths = cells[0].map((_, i) => Math.max(...cells.map(row => String(row[i]).length)));
  return cells.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

// A seat that is not assigned says so in the table; the reasons follow in their own lines. The JSON status stays as it was.
const stateSuffix = row => row.state === 'provisional' ? ' (provisional, not launchable)' : row.state === 'unavailable' ? ' (unavailable)' : '';

/** The composition behind one `team show`: the table rows gain their state, and a required seat the team lacks gains a row, so no needed role is absent. */
function withComposition(team, strategy, composition) {
  const bySeat = new Map(composition.seats.map(seat => [seat.role, seat]));
  const unseated = new Set((strategy.unseatedRoles ?? []).map(entry => entry.role));
  const rows = team.map(row => {
    const seat = bySeat.get(row.role);
    return seat && seat.state !== 'dropped' ? { ...row, state: seat.state, ...(seat.launchable === false ? { launchable: false } : {}) } : row;
  });
  const present = new Set(rows.map(row => row.role));
  const missing = composition.seats.filter(seat => seat.state === 'unavailable' && !present.has(seat.role)).map(seat => ({
    role: seat.role, model: '-', provider: '-', status: statusOf(strategy), state: 'unavailable', launchable: false,
    // A role listed as unseated already prints its reason in the assignment guidance; the others print it here.
    ...(unseated.has(seat.role) ? {} : { blockedReason: shownReasons(seat)[0] ?? '' }) }));
  return [...rows, ...missing];
}

/** Provider text (the selector's own reasons) is sanitized like every other provider text shown; the composition's own sentences are not. */
const shownReason = (seat, reason) => seat.selectorReasons?.includes(reason) ? sanitizeReason(reason) : reason;
const shownReasons = seat => seat.reasons.map(reason => shownReason(seat, reason)).filter(Boolean);

/** The composition as `team show --json` carries it. */
const publicComposition = composition => ({ ...composition, seats: composition.seats.map(({ selectorReasons, ...seat }) => ({ ...seat,
  reasons: shownReasons({ reasons: seat.reasons, selectorReasons }) })) });

const provisionalNote = composition => composition.seats.filter(seat => seat.state === 'provisional').map(seat =>
  `${seat.role}: provisional candidate ${seat.model.displayName ?? seat.model.modelId} (${seat.provider}); source ${seat.source}; confidence ${seat.confidence ?? 'unknown'}; ${shownReasons(seat).join('; ')}. It is never launched automatically.`).join('\n');

/** The proposal as printed: its dropped list, seats and cells follow the composition. */
function printableProposal(strategy) {
  if (!strategy?.proposal) return strategy?.proposal;
  const proposal = reconcileProposal(strategy.proposal, seatCompositionOf(strategy));
  const bySeat = new Map(seatCompositionOf(strategy).seats.map(seat => [seat.role, seat]));
  return { ...proposal, seats: (proposal.seats ?? []).map(seat => seat.state && bySeat.has(seat.role) ? { ...seat, stateReasons: shownReasons(bySeat.get(seat.role)) } : seat) };
}

const pickAnalyst = 'Pick one with kairo team analyze --analyst MODEL.';

// The manual analyst inventory includes every executable model, even without
// benchmark evidence. Ranking is never a CLI choice.
function analystRows(facts) {
  const known = new Map((facts.knownCandidates ?? []).map(m => [m.candidateKey, m]));
  return (facts.analystCatalog?.models ?? []).filter(m => m.available === true)
    .sort((a, b) => a.candidateKey.localeCompare(b.candidateKey))
    .map((m, index) => {
      const source = known.get(m.candidateKey);
      const capacity = facts.providerCapacity?.[m.adapterId];
      const hasQuota = capacity && (Number.isFinite(capacity.quotaRemainingPercent) || capacity.quotaWindows?.length);
      return { number: index + 1, modelId: m.modelId, provider: m.adapterId, candidateKey: m.candidateKey,
        // Current built-in analyst adapters are subscription routes. Explicit
        // billing evidence wins; accessMode describes launchability, not billing.
        access: source?.accessType ?? 'subscription',
        estimatedCost: source?.estimatedAnalysisCost ?? 'unknown',
        quotaTier: hasQuota ? quotaPressure(capacity).tier : 'unknown' };
    });
}

const VERIFY_COMMAND = 'kairo team verify-access --refresh';

// Models whose provider is usable but whose paid access nobody has verified yet. Reading them is local; verifying them is not.
// Fields read, from the setup read of the analyst catalog (the real computeBootstrapAnalystCatalog output):
//   analystCatalog.models[]      adapterId, modelId, candidateKey, selectable (provider eligible), accessVerified
//   analystCatalog.exclusions[]  adapterId, modelId, candidateKey, cause === 'access_unknown' (unverified models kept out of `models`),
//                                counted only when eligibility[adapterId].ok is true
// The manual catalog the CLI lists from (buildManualAnalystCatalog) drops unverified models and has no exclusions, so for the
// empty-list and refusal cases the same facts are read again without the manual mode (`readSetupAutomatic`).
function unverifiedModels(facts) {
  const seen = new Map();
  const add = (m) => { if (m?.adapterId && m?.modelId) seen.set(`${m.adapterId}::${m.modelId}`, { modelId: m.modelId, provider: m.adapterId, candidateKey: m.candidateKey ?? `${m.adapterId}::${m.modelId}` }); };
  for (const m of facts.analystCatalog?.models ?? []) if (m.selectable === true && m.accessVerified === false) add(m);
  for (const m of facts.analystCatalog?.exclusions ?? []) if (m.cause === 'access_unknown' && facts.eligibility?.[m.adapterId]?.ok === true) add(m);
  return [...seen.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId));
}
const publicUnverified = rows => rows.map(({ modelId, provider }) => ({ modelId, provider }));

/** Models `kairo team verify-access --refresh` probes for Claude: the whole catalog, whatever is already cached (null when it cannot be read locally). */
async function claudeRefreshCount() {
  try {
    const { readClaudeModels } = await import('../observability/claude-models.js');
    return (readClaudeModels().models ?? []).filter(model => model?.id).length;
  } catch { return null; }
}

/** What `kairo team verify-access --refresh` consumes for these models, from the service's own cost statement and its real refresh set. */
export async function verifyAccessConsumption(unverified) {
  const parts = [];
  if (unverified.some(m => m.provider === 'claude')) {
    const calls = await claudeRefreshCount();
    if (calls) {
      const { buildClaudeEntitlementVerifyCostStatement } = await import('./service.js');
      parts.push(`It makes one model call per model in the Claude catalog (${calls}) plus a sign-in check, even for models that already have a result, and model calls count against your plan or credits. ${buildClaudeEntitlementVerifyCostStatement({ pendingCount: calls })}`);
    } else parts.push('It makes one model call per model in the Claude catalog plus a sign-in check (the number of calls could not be read here), and model calls count against your plan or credits.');
  }
  if (unverified.some(m => m.provider === 'codex')) parts.push('For Codex it reads the model list and makes no model call.');
  return parts.join(' ');
}

const countByProvider = unverified => {
  const counts = new Map();
  for (const m of unverified) counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
  return [...counts].map(([provider, n]) => `${n} ${provider} model${n === 1 ? '' : 's'}`).join(', ');
};

/** Why the analyst list is empty and what the user does about it, for one result of the analysts operation. */
export async function describeEmptyAnalysts({ emptyReason, unverified = [] }) {
  if (emptyReason === 'access_unverified') {
    const consumption = await verifyAccessConsumption(unverified);
    return { cause: `model access is not verified for ${countByProvider(unverified)}`,
      verify: `${VERIFY_COMMAND}.${consumption ? ` ${consumption}` : ''}` };
  }
  return { cause: 'no usable provider was found', verify: null };
}

// Model evaluation data (Artificial Analysis) may be cached or missing; a suggestion must never read as current then.
function evidenceAge(generatedAt, now = Date.now) {
  if (!Number.isFinite(generatedAt)) return null;
  const hours = Math.max(0, now() - generatedAt) / 3_600_000;
  return hours < 1 ? '<1h' : hours < 48 ? `${Math.round(hours)}h` : `${Math.round(hours / 24)}d`;
}

// The Master section (criterion, session model, host filter) lives in default-preset.js (masterOrchestratorSection), shared with `team default`.

/**
 * The lineage inventory the Master advisory selects with (slice 10): the snapshot's own inventory when it carries one, else its scored
 * evidence rows (non-denied; each row carries its catalog lineage and lifecycle), with the stored published lifecycle attached. Reads
 * stored files only; null when nothing can be read.
 */
async function masterGenerationInventory(intelligence, evidence, homeDir) {
  try {
    const rows = Array.isArray(intelligence.generationInventory) ? intelligence.generationInventory
      : evidence.filter(model => (intelligence.modelEntitlement?.[model.adapterId]?.[model.modelId]?.status ?? null) !== 'denied');
    const [{ readPublishedLifecycle }, { withPublishedLifecycle }] = await Promise.all([import('./default-preset.js'), import('../intelligence/generation-competitiveness.js')]);
    return withPublishedLifecycle(rows, await readPublishedLifecycle({ homeDir }));
  } catch { return null; }
}

function evaluationEvidenceNote(status, age) {
  if (status === 'cached') return `based on cached model evaluation data (${age ? `age ${age}` : 'age unknown'}), not live data`;
  if (status === 'unknown') return 'Model evaluation data is unavailable (no live or cached Artificial Analysis data), so no suggestion is made. Add your own key with: kairo aa-key set';
  return null;
}

function analystTable(rows) {
  const cells = [['Number', 'Model', 'Provider', 'Access', 'Estimated cost', 'Quota tier'],
    ...rows.map(r => [r.number, r.modelId, r.provider, r.access, r.estimatedCost, r.quotaTier])];
  const widths = cells[0].map((_, i) => Math.max(...cells.map(row => String(row[i]).length)));
  return cells.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

// Discovery may read provider metadata, but a preview must not recover runs or write benchmark caches. Previews and read-only
// actions read Artificial Analysis data from its cache only: no request, no write, no lock. An applying action
// (mode 'apply': analyze --yes, approve --yes, rebuild --yes) uses the reader with its own cache persistence, so the six hour reuse, the failed-attempt pause and the lock hold
// across separate processes; only that cache file is written.
async function buildService(homeDir, env = process.env, { mode = 'preview' } = {}) {
  const { createConversationService } = await import('./service.js');
  const { readArtificialAnalysisModels } = await import('../observability/artificial-analysis-models.js');
  const { readOpenRouterBenchmarks } = await import('../observability/openrouter-benchmarks.js');
  const { readHuggingFaceLeaderboard } = await import('../observability/huggingface-leaderboard.js');
  const noWrite = { mkdir: async () => {}, writeAtomicJson: async () => {} };
  return createConversationService({
    homeDir, env, recoverRuns: async () => {}, writeRoutingInputCache: async () => {}, appendUsageSamples: async () => {},
    readArtificialAnalysisModels: mode === 'apply' ? args => readArtificialAnalysisModels(args)
      : args => readArtificialAnalysisModels({ ...args, cacheOnly: true, ...noWrite }),
    readOpenRouterBenchmarks: mode === 'apply' ? args => readOpenRouterBenchmarks({ ...args, env })
      : args => readOpenRouterBenchmarks({ ...args, env, cacheOnly: true, ...noWrite }),
    readHuggingFaceLeaderboard: args => readHuggingFaceLeaderboard({ ...args, ...noWrite })
  });
}

const nextSteps = {
  no_strategy: 'No draft team yet. Run kairo team analyze.',
  no_project: 'No Git project found. Run kairo team analyze --cwd /path/to/project.',
  strategy_active: 'Team is already approved. Run kairo team show.',
  strategy_not_draft: 'Team is not a draft. Run kairo team show.',
  analyzer_required: pickAnalyst,
  analyst_unknown: 'Unknown or unavailable analyst. Run kairo team analysts.',
  analyzer_unavailable: 'Analyst is no longer available. Run kairo team analysts.',
  access_unverified: 'Analyst access is not verified. Run kairo doctor.',
  access_denied: 'Analyst access is denied. Run kairo doctor.',
  access_exhausted: 'Analyst usage is exhausted. Run kairo doctor.',
  approval_blocked: 'Team approval failed validation; draft unchanged. Run kairo team show.',
  confirmation_stale: 'Team changed during confirmation. Run kairo team show.',
  analysis_in_progress: 'Analysis is already running. Wait, then run kairo team show.'
};

const approveCommand = id => (id ? `kairo team approve --yes --proposal ${id}` : 'kairo team approve --yes');
const proposalModel = model => model?.displayName ?? model?.modelId ?? '-';

// A pending proposal is read through the service; a read failure behaves like
// "none pending" so the draft flow keeps working.
async function readPendingProposal(deps, homeDir, cwd, mode = 'preview') {
  try {
    const service = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env, { mode }));
    return typeof service.pendingTeamProposal === 'function' ? { service, pending: await service.pendingTeamProposal({ cwd }) } : { service, pending: null };
  } catch { return { service: null, pending: null }; }
}

function proposalRows(pending, strategy) {
  const current = new Map((strategy?.projectTeam ?? []).map(e => [e.role, proposalModel(e.model)]));
  return (pending.proposal?.projectTeam ?? []).map(e => ({ role: e.role, old: current.get(e.role) ?? '-', new: proposalModel(e.model), why: explainTeamDecision(e) }));
}

// R-b: formation kept a seat whose model has no usable evidence in a primary capability because no measured resource
// was feasible. Activation refuses such a seat until it is resolved or acknowledged; say so when the team is stored.
export function evidenceGapWarnings(team) {
  return (team ?? []).filter(entry => entry?.evidenceGap?.kind === 'relative' && !isCapabilityAcknowledged(entry)).map(entry => {
    const modelId = entry.model?.modelId;
    return `Evidence gap: ${entry.role} has no usable ${entry.evidenceGap.capability} evidence for ${proposalModel(entry.model)}; kairo team approve will be refused until the gap is resolved or you acknowledge it with ${assignCommand(entry.role, modelId)} --yes.`;
  });
}

function proposalGrid(rows) {
  const cells = [['Role', 'Old model', 'New model', 'Why'], ...rows.map(r => [r.role, r.old, r.new, r.why ?? ''])];
  const widths = cells[0].map((_, i) => Math.max(...cells.map(row => String(row[i]).length)));
  return cells.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

const proposalCommands = id => `Approve: ${approveCommand(id)}\nReject: kairo team reject --proposal ${id}`;

function proposalRefusal(action, pending, given) {
  const id = pending?.proposalId;
  const code = id ? 'proposal_mismatch' : 'no_pending_proposal';
  const verb = action === 'approve' ? approveCommand(id) : `kairo team reject --proposal ${id}`;
  const error = !id ? 'No pending team proposal. Run kairo team show.'
    : `${given ? `Proposal ${given} is not the pending one. ` : 'Name the proposal you reviewed. '}The current pending proposal is ${id}. Review it with kairo team approve, then run ${verb}.`;
  return { ok: false, action, code, error };
}

// Approve or reject the pending proposal the human viewed; the id is never defaulted.
async function runPendingProposalCli({ action, options, deps, cwd, strategy, service, pending, log }) {
  const finish = (result, text) => { log(options.json ? JSON.stringify(result) : text); return result; };
  if (action === 'approve' && options.yes !== true) {
    const rows = proposalRows(pending, strategy);
    return finish({ ok: true, action, applied: false, pending: { proposalId: pending.proposalId, source: pending.source, roles: rows } },
      `Pending team proposal ${pending.proposalId} (source ${pending.source}). The approved team stays until you approve.\n${proposalGrid(rows)}\nPreview only. Run ${approveCommand(pending.proposalId)}.`);
  }
  if (options.proposal !== pending.proposalId) {
    const refusal = proposalRefusal(action, pending, options.proposal);
    process.exitCode = 1;
    return finish(refusal, refusal.error);
  }
  try {
    if (action === 'approve') await service.approveRecoveryProposal({ cwd, proposalId: pending.proposalId });
    else await service.rejectRecoveryProposal({ cwd, proposalId: pending.proposalId });
  } catch (error) {
    const result = { ok: false, action, code: `${action}_failed`, error: error.message || `Team ${action} failed. Run kairo team show.` };
    process.exitCode = 1;
    return finish(result, result.error);
  }
  return action === 'approve'
    ? finish({ ok: true, action, applied: true, proposalId: pending.proposalId, strategyStatus: 'approved' }, `Team approved from proposal ${pending.proposalId}. Run kairo team show.`)
    : finish({ ok: true, action, applied: true, proposalId: pending.proposalId }, `Proposal ${pending.proposalId} rejected. The approved team is unchanged.`);
}

async function runTeamRejectCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const { service, pending } = await readPendingProposal(deps, homeDir, cwd);
    if (!pending) {
      const refusal = proposalRefusal('reject', null, options.proposal);
      log(options.json ? JSON.stringify(refusal) : refusal.error);
      process.exitCode = 1;
      return refusal;
    }
    return await runPendingProposalCli({ action: 'reject', options, deps, cwd, strategy: null, service, pending, log });
  } catch (error) {
    const result = { ok: false, action: 'reject', code: 'no_project', error: 'No Git project found. Run kairo team analyze --cwd /path/to/project.' };
    log(options.json ? JSON.stringify(result) : result.error);
    process.exitCode = 1;
    return result;
  }
}

// An active team is never replaced by analyze: the shared setup operation stores
// the result as a pending proposal and the approved team keeps routing until the
// human approves. Access checks and the confirmation binding are the ops layer's.
async function finishReanalysis({ options, cwd, strategy, plan, ops, service, log }) {
  const analyst = plan.change.initialAnalyzer;
  if (options.yes !== true) {
    const result = { ok: true, action: 'analyze', applied: false, spend: plan.spend, strategyStatus: statusOf(strategy), analyst };
    log(options.json ? JSON.stringify(result) : `Re-analyze this project with an approved team: ${cwd}\nAnalyst: ${analyst.model} (${analyst.provider}). This spends provider usage.\nThe approved team keeps routing; the result is stored as a pending proposal.\nPreview only. Run kairo team analyze --analyst ${analyst.modelId}${options.goal ? ` --goal ${JSON.stringify(options.goal)}` : ''} --yes to store a pending proposal.`);
    return result;
  }
  const analysis = await ops.runAnalysis({ confirmationTarget: plan.confirmationTarget });
  if (analysis?.pending !== true || !analysis.proposalId) throw new ConversationOperationError('analyze_failed');
  const pending = await service.pendingTeamProposal({ cwd });
  const rows = pending ? proposalRows(pending, strategy) : [];
  const gapWarnings = evidenceGapWarnings(pending?.proposal?.projectTeam);
  const result = { ok: true, action: 'analyze', applied: true, pending: true, proposalId: analysis.proposalId, strategyStatus: 'approved', roles: rows,
    ...(gapWarnings.length ? { evidenceGapWarnings: gapWarnings } : {}) };
  log(options.json ? JSON.stringify(result) : [`Proposal ${analysis.proposalId} stored. The approved team keeps routing until you approve.`, rows.length ? proposalGrid(rows) : '', ...gapWarnings, proposalCommands(analysis.proposalId)].filter(Boolean).join('\n'));
  return result;
}

const rebuildStatus = r => (r.new.model ? (r.new.assignmentState === 'degraded' ? 'draft (degraded)' : r.new.assignmentState === 'blocked' ? 'draft (blocked)' : 'draft') : 'draft (blocked)');

/**
 * kairo team rebuild [--yes]: recompute the team from the stored analysis with
 * today's logic. Never calls a model or the analyst runner; --yes saves a draft.
 */
export async function runTeamRebuildCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const service = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env, { mode: options.yes === true ? 'apply' : 'preview' }));
    const out = await service.rebuildProjectTeam({ cwd, yes: options.yes === true });
    const rows = out.roles.map(r => ({ role: r.role, old: r.old.model ?? '-', new: r.new.model ?? '-', status: r.changed ? rebuildStatus(r) : `${rebuildStatus(r)} (unchanged)` }));
    const cells = [['Role', 'Old model', 'New model', 'Status'], ...rows.map(r => [r.role, r.old, r.new, r.status])];
    const widths = cells[0].map((_, i) => Math.max(...cells.map(row => String(row[i]).length)));
    const grid = cells.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
    const why = out.roles.filter(r => r.why).map(r => `${r.role}: ${r.why}`).join('\n');
    const manual = [...(out.manualAssignments?.kept ?? []).map(m => `Manual assignment kept: ${m.role}, ${m.model}.`),
      ...(out.manualAssignments?.dropped ?? []).map(m => `Manual assignment not kept: ${m.role}, ${m.model}: ${m.reason}. The seat goes back to what formation produces.`)].join('\n');
    const tail = !out.changed ? 'Nothing changed; the stored team already matches today\'s logic.'
      : out.applied ? (out.pending ? `Draft saved as a pending proposal; the approved team stays until you approve. Run ${approveCommand(out.proposalId)}.` : 'Draft team saved. Run kairo team show, then kairo team approve --yes.')
      : 'Preview only. Run kairo team rebuild --yes to save a draft.';
    const result = { ok: true, action: 'rebuild', ...out };
    log(options.json ? JSON.stringify(result) : [grid, why, manual, tail].filter(Boolean).join('\n'));
    return result;
  } catch (error) {
    const result = { ok: false, action: 'rebuild', code: error.code ?? 'rebuild_failed', error: error.code === 'no_analysis' ? error.message : 'Team rebuild failed. Run kairo team show or kairo doctor.' };
    log(options.json ? JSON.stringify(result) : result.error);
    process.exitCode = 1;
    return result;
  }
}

const modelIdentity = model => model ? `${model.adapterId}/${model.modelId}` : null;
const localTime = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'no reset data';
const phaseRole = entry => entry.model ? `${entry.role}: ${modelIdentity(entry.model)}`
  : `${entry.role}: waiting${Number.isFinite(Date.parse(entry.waitUntil)) ? ` until ${localTime(entry.waitUntil)}` : ' (no reset data)'}`;

function allRolesWaiting(team = []) {
  if (!team.length || team.some(entry => entry.model)) return null;
  const resets = team.map(entry => Date.parse(entry.waitUntil)).filter(Number.isFinite);
  if (!resets.length) return 'All roles wait (no reset data)';
  const missing = team.length - resets.length;
  return `All roles wait until ${localTime(new Date(Math.min(...resets)).toISOString())}${missing ? ` (${missing} roles: no reset data)` : ''}`;
}

function phaseChanges(phasePlan, phase) {
  const waiting = allRolesWaiting(phase.team);
  if (waiting) return waiting;
  const ideal = new Map((phasePlan.idealTeam ?? []).map(entry => [entry.role, modelIdentity(entry.model)]));
  return (phase.team ?? []).filter(entry => !entry.model || modelIdentity(entry.model) !== ideal.get(entry.role))
    .map(phaseRole).join('; ') || 'No changes from ideal team';
}

const CONDITIONAL_FORECAST = ' (conditional forecast: it depends on provider quota windows that have not happened yet)';

function phaseSummary(phasePlan, now, { conditional = false } = {}) {
  const { phases, index, phase } = currentTeamPhase(phasePlan, now);
  if (!phase) return 'Current phase: none';
  const next = phases.slice(index + 1).find(candidate =>
    JSON.stringify((candidate.team ?? []).map(phaseRole)) !== JSON.stringify((phase.team ?? []).map(phaseRole)));
  const changes = allRolesWaiting(next?.team) || next?.team?.filter(entry => {
    const before = phase.team?.find(row => row.role === entry.role);
    return modelIdentity(entry.model) !== modelIdentity(before?.model) || entry.waitUntil !== before?.waitUntil;
  }).map(phaseRole).join('; ');
  return `Current phase: ${index + 1}. Next change: ${next ? `${localTime(next.startsAt)} — ${changes}${conditional ? CONDITIONAL_FORECAST : ''}` : 'none in this forecast'}.`;
}

function compactPhases(phasePlan, phases, now, all) {
  const until = now + 24 * 60 * 60 * 1000;
  const rows = [];
  for (const phase of phases) {
    if (!all && (Date.parse(phase.startsAt) >= until || (phase.endsAt && Date.parse(phase.endsAt) <= now))) continue;
    const endsAt = !all && (!phase.endsAt || Date.parse(phase.endsAt) > until) ? new Date(until).toISOString() : phase.endsAt;
    const changes = phaseChanges(phasePlan, phase);
    const previous = rows.at(-1);
    if (previous?.changes === changes && Date.parse(previous.endsAt) === Date.parse(phase.startsAt)) previous.endsAt = endsAt;
    else rows.push({ ...phase, endsAt, changes });
  }
  return rows;
}

async function runTeamPlanCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const service = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env));
    const { phasePlan } = await service.rebuildProjectTeam({ cwd, yes: false });
    const now = (deps.now ?? Date.now)();
    const { phases } = currentTeamPhase(phasePlan, now);
    // The shared CLI parser already maps --all to helpAll; do not change JSON.
    const all = options.all === true || options.helpAll === true;
    const visible = compactPhases(phasePlan, phases, now, all);
    const cells = [['Phase', 'From (local)', 'Until (local)', 'Changes from ideal / waiting'],
      ...visible.map((phase, index) => [index + 1, localTime(phase.startsAt),
        phase.endsAt ? localTime(phase.endsAt) : 'onward', phase.changes])];
    const widths = cells[0].map((_, i) => Math.max(...cells.map(row => String(row[i]).length)));
    const grid = cells.map(row => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
    const scope = all ? '' : '\nNext 24 hours. Run kairo team plan --all for the full forecast.';
    log(options.json ? JSON.stringify(phasePlan) : `${phaseSummary({ ...phasePlan, phases: visible }, now)}\n${grid}${scope}`);
    return phasePlan;
  } catch (error) {
    const result = { ok: false, action: 'plan', code: error.code ?? 'plan_failed',
      error: error.code === 'no_analysis' ? error.message : 'Team plan failed. Run kairo team show or kairo doctor.' };
    log(options.json ? JSON.stringify(result) : result.error);
    process.exitCode = 1;
    return result;
  }
}

/**
 * `kairo team preflight [--refresh] [--cwd PATH] [--json]`: account-level quota, access and catalog evidence for Claude and Codex.
 * It needs no git repository and no approved team, so no project root is resolved (`--cwd` is accepted for uniformity).
 * Exit code: 0 when the report was produced with no error entry (unknown or expired evidence is data, shown with its validity);
 * 1 when a provider or reader reported an error, or the command itself failed, as `team verify-access` does.
 */
async function runPreflightCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const service = deps.getService ? await deps.getService() : await buildPreflightService(homeDir, deps.env ?? process.env);
    const result = await service.preflight({ cwd: options.cwd, refresh: options.refresh === true });
    log(options.json ? JSON.stringify(result) : formatPreflight(result));
    if (!result.ok) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, action: 'preflight', error: error.message };
    log(options.json ? JSON.stringify(result) : `Preflight failed: ${error.message}`);
    process.exitCode = 1;
    return result;
  }
}

/**
 * `kairo team default [--json] [--details] [--cwd PATH] [--level high|medium|low]`: the official default team, an account-scope recommendation (R1).
 * Without flags it prints a short readable view (cells, roles, model, provider, effort, approval status, models considered and left out);
 * `--details` prints the full report (evidence, access, quota, launchability, authorization); `--json` is the machine form and ignores `--details`.
 * `--level` (D2) computes the team for that level of work; without it the output equals `--level medium`. It needs no git repository,
 * no approved team, no analysis and no inference, reads persisted evidence only (no process, no network, no write) and has no refresh option.
 * `--cwd` is accepted and informational. Exit code as `team preflight`: 1 only when an evidence reader reported an error or the command failed.
 */
async function runDefaultPresetCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const env = deps.env ?? process.env;
    const service = deps.getService ? await deps.getService() : await buildPreflightService(homeDir, env);
    const { buildDefaultPreset, formatDefaultPreset, formatDefaultTeamSummary } = await import('./default-preset.js');
    // G3: the Master section is recommended for the active host session (--host, KAIRO_HOST or the runtime markers); unknown is host_unknown.
    // Two runtime markers at once leave the host unknown here (the preset itself never depended on a host); an explicit unsupported
    // --host or KAIRO_HOST still fails as in every other team command.
    let activeHost;
    try { activeHost = resolveActiveHost({ host: options.roleHost, env }); } catch (error) {
      if (error?.code !== 'ambiguous_host') throw error;
      activeHost = { id: null, source: 'ambiguous', model: null, reason: error.message };
    }
    // `deps.defaultPresetEvidence` (tests only) replaces the shipped official and independent snapshots with fixtures.
    // D2: --level high|medium|low (default medium, identical to no --level); the approval scope is always the default (medium) team.
    if (options.presetLevel != null && options.defaultAction === 'approve') throw new Error('kairo team default approve takes no --level: it approves the default (medium) team.');
    const approvals = await import('./official-team-approval.js');
    const stored = await approvals.readOfficialTeamApproval(homeDir);
    // Policy before seats: the status reads the composition filtered by the stored approval; the `approve` preview stays unfiltered (it shows the whole candidate set).
    const result = await buildDefaultPreset({ service, homeDir, cwd: options.cwd, env, userHome: deps.userHome, activeHost,
      ...(options.presetLevel != null ? { level: options.presetLevel } : {}), ...(deps.defaultPresetEvidence ?? {}),
      ...(options.defaultAction !== 'approve' && stored.state === 'present' ? { approvalRecord: stored.record } : {}) });
    if (options.defaultAction === 'approve') return await runDefaultApproveCli({ options, deps, homeDir, preset: result, approvals, log });
    // G4 (T14): the approval state against this composition (read-only): none, valid or stale with the events, or invalid.
    result.approval = approvals.evaluateOfficialApproval(stored, result);
    // Human output: the short readable view; `--details` prints the full report (the previous output). `--json` is the same as before.
    log(options.json ? JSON.stringify(result)
      : options.details === true ? [formatDefaultPreset(result), approvals.approvalLine(result.approval)].join('\n')
        : formatDefaultTeamSummary(result, { approval: result.approval, host: activeHost?.id ?? null }));
    if (!result.ok) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, action: options.defaultAction === 'approve' ? 'default approve' : 'default', error: error.message };
    log(options.json ? JSON.stringify(result) : `Default team ${options.defaultAction === 'approve' ? 'approval ' : ''}failed: ${error.message}`);
    process.exitCode = 1;
    return result;
  }
}

/**
 * `kairo team default approve [--yes --fingerprint FP] [--json]` (G4, T14). Without --yes: the approved scope (policy, providers, models,
 * roles, efforts, alternatives, constraints) and its Approval Fingerprint, nothing written. With --yes: the confirmation must carry the
 * previewed fingerprint, and it is accepted only when the scope recomputed now has that same fingerprint; otherwise it is refused and the
 * preview must be shown again. One account-scoped record is written (next version). No Git, no project strategy, no launch, write or
 * delivery permission; never automatic.
 */
async function runDefaultApproveCli({ options, deps, homeDir, preset, approvals, log }) {
  const scope = approvals.approvalScopeOf(preset);
  const approvalFingerprint = approvals.approvalFingerprintOf(scope);
  const compositionFingerprint = approvals.compositionFingerprintOf(preset);
  const current = approvals.evaluateOfficialApproval(await approvals.readOfficialTeamApproval(homeDir), preset);
  const refuse = (code, error) => {
    const result = { ok: false, action: 'default approve', applied: false, code, error };
    log(options.json ? JSON.stringify(result) : error);
    process.exitCode = 1;
    return result;
  };
  const next = `kairo team default approve --yes --fingerprint ${approvalFingerprint}`;
  if (options.yes !== true) {
    const result = { ok: true, action: 'default approve', applied: false, presetVersion: preset.presetVersion, approvalFingerprint, compositionFingerprint, scope,
      currentApproval: current, grants: { ...approvals.APPROVAL_GRANTS }, next,
      ...(typeof options.fingerprint === 'string' ? { fingerprintMatches: options.fingerprint === approvalFingerprint } : {}) };
    log(options.json ? JSON.stringify(result) : formatApprovalPreview(result));
    return result;
  }
  if (typeof options.fingerprint !== 'string' || !options.fingerprint) {
    return refuse('fingerprint_required', 'Approval needs the fingerprint shown in the preview. Run kairo team default approve, review the scope, then kairo team default approve --yes --fingerprint FP. Nothing was written.');
  }
  if (options.fingerprint !== approvalFingerprint) {
    return refuse('approval_fingerprint_mismatch', 'The approved scope is not the one previewed with that fingerprint (it changed since the preview, or the fingerprint is wrong). Run kairo team default approve to preview the current scope, then approve it again. Nothing was written.');
  }
  if (!preset.ok) return refuse('evidence_error', 'An evidence reader reported an error, so the scope cannot be approved. Run kairo team default to see it. Nothing was written.');
  if (!(preset.seats ?? []).some((seat) => seat.available)) return refuse('nothing_to_approve', 'No official role has a seat, so there is no scope to approve. Nothing was written.');
  const record = await approvals.writeOfficialTeamApproval(homeDir, { scope, approvalFingerprint, compositionFingerprint, presetVersion: preset.presetVersion, now: deps.now ?? Date.now });
  const result = { ok: true, action: 'default approve', applied: true, version: record.version, approvedAt: record.approvedAt, approvalFingerprint, compositionFingerprint,
    presetVersion: preset.presetVersion, grants: record.grants,
    note: 'Approval grants no launch, write or delivery permission and creates no project strategy; execution stays with the Execution Gate. Select the team with kairo team use default [--global].' };
  log(options.json ? JSON.stringify(result) : `Official default team approved: version ${record.version}, ${approvalFingerprint}.\n${result.note}`);
  return result;
}

/** The approval preview, one section per approved dimension. */
function formatApprovalPreview(result) {
  const { scope } = result;
  const lines = [`Approve the official default team ${result.presetVersion} (account scope; approving grants no launch, write or delivery permission):`,
    `policy: ${scope.policy.version}; ${scope.policy.selector}`,
    `providers: ${scope.providers.join(', ') || 'none'}`,
    `models: ${scope.models.join(', ') || 'none'}`,
    `roles: ${scope.roles.map((row) => `${row.role} (${row.responsibilities.cell ?? 'no cell'}, ${row.responsibilities.permission ?? 'no permission'})`).join(', ')}`,
    'efforts:', ...Object.entries(scope.efforts).map(([role, models]) => `  ${role}: ${Object.entries(models).map(([key, levels]) => `${key} [${levels.join(', ')}]`).join('; ') || 'none (unseated)'}`),
    'declared limits:', ...Object.entries(scope.declared ?? {}).map(([key, limits]) => `  ${key}: efforts ${limits.efforts.length ? limits.efforts.join(', ') : 'not declared'}; `
      + `context window ${limits.contextWindow ?? 'not declared'}`),
    'alternatives:', ...Object.entries(scope.alternatives).map(([role, keys]) => `  ${role}: ${keys.join(', ') || 'none (unseated)'}`),
    `constraints: reviewer independence (${scope.constraints.independence.reviewer}); billing ${scope.constraints.billing.mode}; at most ${scope.constraints.limits.modelRoleCap} roles per physical model; permissions granted: none`,
    `Approval Fingerprint: ${result.approvalFingerprint}`,
    `Composition Fingerprint (now): ${result.compositionFingerprint}`,
    `Current approval: ${result.currentApproval.state}`,
    `Preview only. Run ${result.next}`];
  return lines.join('\n');
}

/**
 * `kairo team use default [--global] | project [--global] [--cwd PATH] [--json]` (G5, T15, R6). Writes one selection record (global, or
 * for this project) and nothing else: no approval, no strategy write, no analysis. Selecting is not approving and grants no execution.
 */
async function runTeamUseCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const target = options.useTarget;
    if (target !== 'default' && target !== 'project') throw Object.assign(new Error('Use kairo team use default [--global], kairo team use project [--global].'), { code: 'usage_error' });
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const scope = options.global === true ? 'global' : 'project';
    const projectRoot = scope === 'project' ? await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd) : null;
    const { writeTeamSelection, readTeamSelection, publicSelection } = await import('./team-selection.js');
    await writeTeamSelection({ homeDir, scope, team: target, projectRoot, now: deps.now ?? Date.now });
    const inEffect = projectRoot ? await readTeamSelection({ homeDir, projectRoot }) : null;
    const result = { ok: true, action: 'use', team: target, scope, ...(projectRoot ? { projectRoot, inEffect: publicSelection(inEffect) } : {}),
      analysisRun: false, execution: { authorized: false, reasonCode: 'official_team_execution_not_authorized' } };
    if (target === 'default') {
      const { readOfficialTeamState } = await import('./official-team-approval.js');
      const state = await readOfficialTeamState({ homeDir, env: deps.env ?? process.env, now: deps.now }, { officialTeam: officialTeamDeps(deps) });
      result.approval = state.approval;
    } else if (projectRoot) {
      const strategy = await readProjectStrategy(homeDir, projectRoot);
      result.strategyStatus = strategy ? statusOf(strategy) : 'none';
    }
    log(options.json ? JSON.stringify(result) : formatUse(result));
    return result;
  } catch (error) {
    const result = { ok: false, action: 'use', code: error.code ?? 'use_failed', error: error.message };
    log(options.json ? JSON.stringify(result) : error.message);
    process.exitCode = 1;
    return result;
  }
}

/** The service and fixture evidence the official team is composed on (the CLI's own deps; tests inject fixtures). */
function officialTeamDeps(deps) {
  return { ...(deps.getService ? { getService: deps.getService } : {}), ...(deps.defaultPresetEvidence ? { evidence: deps.defaultPresetEvidence } : {}),
    ...(deps.userHome ? { userHome: deps.userHome } : {}), ...(deps.env ? { env: deps.env } : {}) };
}

/**
 * The official team in effect for `team show` (read-only composition, as `team default`): `view` holds the approval state and seats, never
 * launchable; `master` is the composed preset's Master section (null when the selection is unreadable or the composition failed).
 */
async function officialTeamView({ homeDir, deps, options, selection }) {
  if (!selection.team) return { view: { approval: { state: 'unknown', reason: 'the team selection record cannot be read' }, seats: [], launchable: false,
    execution: { authorized: false, reasonCode: 'team_selection_unreadable' } }, master: null };
  const { readOfficialTeamState } = await import('./official-team-approval.js');
  let activeHost = null;
  try { activeHost = resolveActiveHost({ host: options.roleHost, env: deps.env ?? process.env }); } catch { activeHost = null; }
  const state = await readOfficialTeamState({ homeDir, env: deps.env ?? process.env, now: deps.now, activeHost: activeHost?.id ? activeHost : null }, { officialTeam: officialTeamDeps(deps) });
  const view = { presetVersion: state.preset?.presetVersion ?? null, approval: state.approval,
    seats: (state.preset?.seats ?? []).map((seat) => ({ role: seat.role, available: seat.available === true, tier: seat.tier ?? null, provider: seat.provider ?? null,
      modelId: seat.modelId ?? null, configurationKey: seat.available ? seat.configurationKey ?? null : null, launchable: false })),
    launchable: false, execution: { authorized: false, reasonCode: 'official_team_execution_not_authorized' }, ...(state.error ? { error: state.error } : {}) };
  // C6: the composed preset's shared Master section (masterOrchestratorSection), returned apart from the view so the `team show` output with
  // a project strategy is unchanged; the first-run path (no strategy) renders it.
  return { view, master: state.preset?.suggestedMasterOrchestrator ?? null };
}

/** The `team show` lines naming the team in effect. */
function officialTeamLines(selection, official, hasProjectTeam) {
  const where = selection.scope === 'global' ? 'selected globally' : 'selected for this project';
  if (selection.team === 'project') return [`Team in effect: project team (${where}).`];
  if (!selection.team) return ['Team in effect: unknown (the team selection record cannot be read); nothing is routed and no other team stands in. Run kairo team use default or kairo team use project.'];
  return [`Team in effect: official default team (${where}); selecting is not approving.`,
    approvalLine(official.approval) ?? `approval: ${official.approval?.state}`,
    'execution: not authorized; official-team seats are not launchable while the Execution Gate is incomplete; no other team stands in.',
    ...official.seats.map((seat) => seat.available ? `  ${seat.role}: ${seat.tier}: ${seat.configurationKey}; not launchable` : `  ${seat.role}: unavailable`),
    ...(hasProjectTeam ? ['Project team preserved, not in effect (return with kairo team use project):'] : [])];
}

function formatUse(result) {
  const where = result.scope === 'global' ? 'globally (every project without its own selection)' : `for this project (${result.projectRoot})`;
  if (result.team === 'project') {
    return `Selected the project team ${where}. The project strategy is unchanged and no analysis ran (strategy: ${result.strategyStatus ?? 'per project'}).`;
  }
  const approval = result.approval?.state ?? 'none';
  return [`Selected the official default team ${where}. Selecting is not approving.`,
    approval === 'valid'
      ? 'Approval: valid. Execution is still not authorized: official-team seats are not launchable while the Execution Gate is incomplete.'
      : `Approval: ${approval}. Governed delegation is blocked (no other team stands in) until the official team is approved with kairo team default approve; even then it is not launchable while the Execution Gate is incomplete.`,
    'Return to the specialized project team with kairo team use project.'].join('\n');
}

/** The service the preflight runs on: no routing host is resolved (accountScope), the routing-input cache writer is a no-op as a second guard; no other store is replaced. */
async function buildPreflightService(homeDir, env) {
  const { createConversationService } = await import('./service.js');
  return createConversationService({ homeDir, env, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {} });
}

/** Cached access display is probe-free; refresh uses the shared entitlement service. */
async function runVerifyAccessCli(options, deps) {
  const log = deps.log ?? console.log;
  try {
    const cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const { resolveTeamProviders } = await import('../profile.js');
    const providerIds = (deps.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: cwd }))
      .filter(id => ['claude', 'codex'].includes(id));
    const service = deps.getService ? await deps.getService()
      : await buildService(homeDir, deps.env ?? process.env);
    const result = await service.verifyTeamAccess({ cwd, refresh: options.refresh === true, providerIds,
      beforeProbe: options.json ? null : ({ costStatement }) => log(costStatement) });
    const lines = [`Model access (${options.refresh ? 'refreshed' : 'cached; account identity not rechecked'})`];
    for (const provider of result.providers) {
      const count = status => provider.models.filter(model => model.status === status).length;
      // A probe timeout is a technical result, still counted as unverified (never access); shown apart from never tested and denied.
      const timedOut = provider.models.filter(model => model.evidence === 'probe_timeout').length;
      lines.push(`${provider.providerId}: ${count('allowed')} allowed, ${count('denied')} rejected, ${count('unverified')} unverified${timedOut ? ` (${timedOut} probe_timeout)` : ''}${provider.error ? `; ${provider.error}` : ''}`);
      for (const model of provider.models) {
        lines.push(`  ${model.modelId}: ${model.status}${model.evidence === 'probe_timeout' ? ' (probe_timeout)' : ''}; age ${model.age ?? 'unknown'}; ${model.reason}${model.cause ? ` (cause: ${model.cause})` : ''}`);
      }
    }
    log(options.json ? JSON.stringify(result) : lines.join('\n'));
    if (!result.ok) process.exitCode = 1;
    return result;
  } catch (error) {
    const result = { ok: false, action: 'verify-access', error: error.message };
    log(options.json ? JSON.stringify(result) : `Access verification failed: ${error.message}`);
    process.exitCode = 1;
    return result;
  }
}

const shellWord = word => /^[A-Za-z0-9._:\/-]+$/.test(word) ? word : JSON.stringify(word);
const assignCommand = (role, model = 'MODEL') => `kairo team assign --role ${shellWord(role)} --model ${shellWord(model)}`;
const modelLabel = m => `${m.modelId} (${m.provider})`;

/**
 * The models with verified access a seat can take, read through the service (the edit catalog already drops models whose
 * access is denied or unverified), and the next step when there are none. Read-only; a service that cannot answer yields none.
 */
async function assignmentGuidance({ deps, homeDir, cwd, strategy, options }) {
  const needing = [
    ...(strategy.projectTeam ?? []).filter(entry => !entry.model).map(entry => ({ role: entry.role, kind: 'no_model', reason: entry.reason ? sanitizeReason(entry.reason) : null })),
    ...(strategy.unseatedRoles ?? []).map(entry => ({ role: entry.role, kind: 'no_seat', reason: entry.reason ? sanitizeReason(entry.reason) : null }))
  ];
  if (!needing.length) return null;
  let service = null;
  try { service = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env)); } catch { service = null; }
  let facts = null;
  try { facts = service?.readSetup ? await service.readSetup({ cwd }) : null; } catch { facts = null; }
  const rows = [];
  for (const need of needing) {
    let models = [];
    try { models = service?.getProjectTeamEditCatalog ? (await service.getProjectTeamEditCatalog({ cwd, role: need.role })).models : facts?.editCatalogs?.[need.role] ?? []; } catch { models = []; }
    rows.push({ ...need, assignable: models.filter(m => m.available === true)
      .map(m => ({ modelId: m.modelId, provider: m.adapterId, candidateKey: m.candidateKey }))
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId)),
      command: assignCommand(need.role) });
  }
  let nextStep = null;
  if (rows.some(row => !row.assignable.length) && options.json !== true) {
    const unverified = facts ? unverifiedModels(facts) : [];
    nextStep = unverified.length
      ? `To check model access: ${VERIFY_COMMAND}. ${await verifyAccessConsumption(unverified)}`.trim()
      : 'No usable provider model was found. Run kairo team providers to see what is missing.';
  }
  return { rows, nextStep };
}

function assignmentLines(guidance, strategy) {
  if (!guidance) return '';
  const draft = strategy.status === 'suggested';
  const blocks = guidance.rows.map(row => {
    const lines = [`${row.role}: capability unverified (${row.kind === 'no_seat' ? 'no seat' : 'no model assigned'})${row.kind === 'no_seat' && row.reason ? `. ${row.reason}` : ''}`];
    if (row.assignable.length) lines.push('Available models with verified access:', ...row.assignable.map(m => `- ${modelLabel(m)}`));
    else lines.push(`No model with verified access can be assigned to ${row.role} yet.`);
    lines.push('No capability evaluation is available for this role.');
    lines.push(draft ? `Select a model manually with ${row.command}, or leave the role unassigned.` : 'Assignments change only while the team is a draft; this team is approved.');
    return lines.join('\n');
  });
  return [...blocks, guidance.nextStep].filter(Boolean).join('\n');
}

const assignNextStep = {
  no_strategy: 'Run kairo team analyze.',
  no_project: 'Run kairo team analyze --cwd /path/to/project.',
  strategy_not_draft: 'Run kairo team show.',
  role_unknown: 'Run kairo team show to see the roles of this team.',
  candidate_unavailable: 'Run kairo team show to see the models you can assign.',
  access_denied: 'Run kairo team show to see the models you can assign.',
  access_exhausted: 'Run kairo team show to see the models you can assign.',
  confirmation_stale: 'The team changed while you confirmed. Run kairo team assign again without --yes.'
};

/** kairo team assign --role ROLE --model MODEL [--yes]: the existing assignment preview and confirmation, nothing else. */
export async function runTeamAssignCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  const fail = (code, error) => {
    const result = { ok: false, action: 'assign', code, error };
    log(options.json ? JSON.stringify(result) : error);
    process.exitCode = 1;
    return result;
  };
  let cwd;
  try { cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd); }
  catch { return fail('no_project', nextSteps.no_project); }
  try {
    const homeDir = deps.homeDir ?? resolveHomeDir();
    if (typeof options.role !== 'string' || !options.role || typeof options.model !== 'string' || !options.model) {
      return fail('assign_arguments', 'Name the role and the model: kairo team assign --role ROLE --model MODEL [--yes]. Run kairo team show to see the roles and the models you can assign.');
    }
    if (!await readProjectStrategy(homeDir, cwd)) return fail('no_strategy', nextSteps.no_strategy);
    const service = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env, { mode: 'preview' }));
    const ops = createConversationOperations({ cwd, getService: async () => service });
    const role = roleIdsOnRead(options.role)[0];
    const facts = await service.readSetup({ cwd });
    const matches = (facts.editCatalogs?.[role] ?? []).filter(m => m.modelId === options.model || m.candidateKey === options.model);
    if (matches.length > 1) {
      return fail('candidate_ambiguous', `${options.model} matches more than one candidate for ${role}: ${matches.map(m => m.candidateKey).join(', ')}. Pass one candidate key as --model.`);
    }
    const plan = await ops.planSetup({ action: 'set_assignment', role, candidateKey: matches[0]?.candidateKey ?? options.model });
    if (plan.decision !== 'READY') {
      // An unverified model that has no evaluation is not a known candidate of the edit catalog, so it is also looked up among the unverified models.
      const known = plan.reasonCode === 'access_unverified' ? (facts.knownCandidates ?? []).find(c => c.candidateKey === options.model || c.modelId === options.model) : null;
      const hidden = !known && ['access_unverified', 'candidate_unavailable'].includes(plan.reasonCode)
        ? unverifiedModels(facts).find(m => m.candidateKey === options.model || m.modelId === options.model) : null;
      const held = known ?? (hidden ? { modelId: hidden.modelId, adapterId: hidden.provider } : null);
      const verify = held ? ` To check it: ${VERIFY_COMMAND}. ${await verifyAccessConsumption([{ modelId: held.modelId, provider: held.adapterId }])}`.trimEnd() : '';
      return fail(plan.reasonCode, [plan.why, held ? verify.trim() : assignNextStep[plan.reasonCode]].filter(Boolean).join(' '));
    }
    const { change, warnings } = plan;
    const before = change.from?.model ? `${change.from.model} (${change.from.provider}${change.from.source ? `, ${change.from.source}` : ''})` : 'no model';
    const after = `${change.to.model} (${change.to.provider})`;
    if (options.yes !== true) {
      const result = { ok: true, action: 'assign', applied: false, role, from: change.from, to: change.to, warnings, ...(change.capability ? { capability: change.capability } : {}) };
      log(options.json ? JSON.stringify(result) : [`Assign ${after} to ${role} in the draft team.`, `Now: ${before}`, `New: ${after}`, ...warnings,
        `Preview only. Run ${assignCommand(role, options.model)} --yes to apply.`].join('\n'));
      return result;
    }
    const applied = await ops.setAssignment({ confirmationTarget: plan.confirmationTarget });
    const result = { ok: true, action: 'assign', applied: true, role, from: change.from, to: change.to, warnings, ...(change.capability ? { capability: change.capability } : {}) };
    log(options.json ? JSON.stringify(result) : [`Assigned ${after} to ${role}. This changed no other role.`, ...warnings.filter(w => w.startsWith(CAPABILITY_PREFIX)),
      'Run kairo team show, then kairo team approve --yes.'].join('\n'));
    return result;
  } catch (error) {
    const code = error.code ?? 'assign_failed';
    return fail(code, `${error.code && assignNextStep[code] ? `${error.message ?? code} ${assignNextStep[code]}` : 'Team assign failed. Run kairo team show or kairo doctor.'}`);
  }
}

/** Plain CLI over the same fresh plan/confirmation operations as MCP. */
export async function runTeamCli(options, deps = {}) {
  if (options.teamAction === 'onboarding') return (await import('./onboarding.js')).runTeamOnboardingCli(options, deps);
  if (options.teamAction === 'escalate') {
    const log = deps.log ?? console.log;
    let result;
    try {
      const { escalateTeam } = await import('./escalation.js');
      result = await escalateTeam({ cwd: options.cwd, homeDir: deps.homeDir, handoff: {
        goal: options.goal, authorizedFiles: options.authorizedFiles, preservedContracts: options.preservedContracts,
        decisionsTaken: options.decisionsTaken ?? [], acceptanceChecks: options.acceptanceChecks,
        workBudget: options.workBudget, escalationCondition: options.escalationCondition,
        escalation: { to: options.to, reason: options.reason, evidence: options.evidence }
      } }, deps);
    } catch (error) {
      result = { ok: false, code: error.code ?? 'escalation_failed', reason: error.message };
    }
    log(options.json ? JSON.stringify(result) : result.ok
      ? `Frontier Authority: ${result.authority.model.displayName ?? result.authority.model.modelId} (${result.authority.provider}); remaining budget: ${result.budget.remaining}/${result.budget.cap}`
      : `${result.code}: ${result.reason}`);
    if (!result.ok) process.exitCode = 1;
    return result;
  }
  if (options.teamAction === 'verify-access') return runVerifyAccessCli(options, deps);
  if (options.teamAction === 'preflight') return runPreflightCli(options, deps);
  if (options.teamAction === 'default') return runDefaultPresetCli(options, deps);
  if (options.teamAction === 'use') return runTeamUseCli(options, deps);
  if (options.teamAction === 'providers') return (await import('./providers-cli.js')).runTeamProvidersCli(options, deps);
  if (options.teamAction === 'catalog') return (await import('../catalog/catalog-cli.js')).runTeamCatalogCli(options, deps);
  if (options.teamAction === 'running') return (await import('./running-cli.js')).runTeamRunningCli(options, deps);
  if (options.teamAction === 'launches') return (await import('./launch-view.js')).runTeamLaunchesCli(options, deps);
  if (options.teamAction === 'consumption') return (await import('./launch-consumption.js')).runTeamConsumptionCli(options, deps);
  if (options.teamAction === 'pacing') return (await import('./pacing-cli.js')).runTeamPacingCli(options, deps);
  if (options.teamAction === 'plan') return runTeamPlanCli(options, deps);
  if (options.teamAction === 'routes') return (await import('./team-routes-view.js')).runTeamRoutesCli(options, deps);
  if (options.teamAction === 'rebuild') return runTeamRebuildCli(options, deps);
  if (options.teamAction === 'assign') return runTeamAssignCli(options, deps);
  if (options.teamAction === 'reject') return runTeamRejectCli(options, deps);
  const log = deps.log ?? console.log;
  const action = options.teamAction;
  let stage = 'project';
  let approvalReasons = [];
  try {
    if (action === 'analyze' && options.timeoutMs != null
      && (!Number.isInteger(options.timeoutMs) || options.timeoutMs % 1000 !== 0
        || options.timeoutMs < 60000 || options.timeoutMs > 1800000)) {
      stage = action;
      const failure = new ConversationOperationError('usage_error');
      failure.detail = 'Invalid --timeout value. Use an integer from 60 to 1800 seconds';
      throw failure;
    }
    const cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    stage = action;
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const readStrategy = () => readProjectStrategy(homeDir, cwd);
    let strategy = await readStrategy();
    // G5 (T15): `team show` names the team in effect. Only an existing selection record adds anything: without one the output is unchanged.
    let teamSelection = null;
    let officialTeam = null;
    if (action === 'show') {
      const { readTeamSelection, publicSelection } = await import('./team-selection.js');
      teamSelection = await readTeamSelection({ homeDir, projectRoot: cwd });
      let officialMaster = null;
      if (teamSelection && teamSelection.team !== 'project') ({ view: officialTeam, master: officialMaster } = await officialTeamView({ homeDir, deps, options, selection: teamSelection }));
      teamSelection = publicSelection(teamSelection);
      // The official team in effect needs no project strategy: show it alone, with the composed preset's shared Master section (C6), the
      // same section `team default` renders.
      if (!strategy && officialTeam) {
        const result = { ok: true, action, strategyStatus: 'none', teamSelection, officialTeam, team: [], ...(officialMaster ? { suggestedMasterOrchestrator: officialMaster } : {}) };
        let lines = officialTeamLines(teamSelection, officialTeam, false);
        if (!options.json && officialMaster) lines = [...lines, ...(await import('./default-preset.js')).formatMasterSection(officialMaster)];
        log(options.json ? JSON.stringify(result) : lines.join('\n'));
        return result;
      }
    }
    if (!['analyze', 'analysts'].includes(action) && !strategy) throw new ConversationOperationError('no_strategy');
    const reanalysis = action === 'analyze' && strategy?.status === 'active';
    if (action === 'approve') {
      const { service, pending } = await readPendingProposal(deps, homeDir, cwd, options.yes === true ? 'apply' : 'preview');
      if (pending) return await runPendingProposalCli({ action, options, deps, cwd, strategy, service, pending, log });
    }
    let result;
    let reformLine = null;
    let reapprovalLine = null;
    let pendingReform = null;
    let assignment = null;
    if (action === 'show') {
      let intelligence = {};
      try {
        // Read-only advisory: an injected service supplies a snapshot; otherwise only the cached routing
        // inputs are read, so `show` never probes providers or writes provider config or caches.
        if (deps.getService) intelligence = (await (await deps.getService()).snapshot({ cwd })).modelIntelligence ?? {};
        else {
          const cache = await readRoutingInputCache(homeDir, cwd);
          intelligence = cache ? { status: 'cached', age: evidenceAge(cache.generatedAt, deps.now), scoredAll: cache.models, eligibility: cache.eligibility, modelEntitlement: cache.modelEntitlement,
            providerCapacity: cache.providerCapacity, registry: hydrateRoutingRegistry(cache.registry) } : {};
        }
      } catch { /* Missing evidence yields an honest null advisory, never a guessed assignment. */ }
      const evidence = intelligence.scoredAll ?? [];
      const advisoryPool = evidence.filter(model => {
        const entitlement = intelligence.modelEntitlement?.[model.adapterId]?.[model.modelId]
          ?? (model.adapterId === 'claude' ? intelligence.claudeEntitlement?.[model.modelId] : null);
        // Billing (slice 1): the Master suggestion never names a model billing does not admit, whatever its entitlement.
        return (!entitlement || entitlement.status === 'allowed') && !catalogRowBillingGate(model);
      });
      const selectFrom = (pool, capabilities, extra = {}) => buildAiTeam(pool, intelligence.eligibility ?? {}, intelligence.registry ?? null,
        capabilities, { providerCapacity: intelligence.providerCapacity, ...extra });
      const select = capabilities => selectFrom(advisoryPool, capabilities);
      // Slice 9: the Master runs in the active host session, so only candidates that host can run are considered, and the
      // filter applies before selection. An unknown host assumes no provider: no candidate at all (host_unknown).
      const host = resolveActiveHost({ host: options.roleHost, env: deps.env ?? process.env });
      // Slice 10: the Master advisory is ordinary selection, so the generation inventory goes with it: a superseded model (stored published
      // lifecycle first, catalog lineage second) is never suggested (justified_legacy is only a recommendation, never an authorization). Stored files only, no fetch or spawn.
      // G3 (T13): the per-host recommendations are shown even when the active host is unknown, so the inventory is always read.
      const generationInventory = await masterGenerationInventory(intelligence, evidence, homeDir);
      const evidenceNote = evaluationEvidenceNote(intelligence.status, intelligence.age);
      // G3 (T13): the same Master section `team default` renders (masterOrchestratorSection), on this snapshot's evidence.
      const { masterOrchestratorSection, readPublishedModels } = await import('./default-preset.js');
      const suggestedMasterOrchestrator = masterOrchestratorSection({ pool: advisoryPool, eligibility: intelligence.eligibility ?? {}, registry: intelligence.registry ?? null,
        providerCapacity: intelligence.providerCapacity, generationInventory, activeHost: host, publishedModels: await readPublishedModels({ homeDir }),
        evidence: intelligence.status ? { status: intelligence.status, age: intelligence.age ?? null, note: evidenceNote ?? undefined } : null });
      const migrationCaps = Object.fromEntries((strategy.projectTeam ?? []).filter(row => ROLE_REGISTRY[row.role])
        .map(row => [row.role, strategy.roleCapabilities?.[row.role] ?? ROLE_REGISTRY[row.role].capabilities]));
      strategy = tierReapprovalDocument(strategy, evidence, select(migrationCaps));
      const reformLog = await readTeamReform(homeDir, cwd);
      pendingReform = unannouncedReform(reformLog);
      const composition = seatCompositionOf(strategy);
      let team = rowsOf(strategy);
      if (host.id && strategy.status === 'active') team = await Promise.all(team.filter(row => row.role !== 'Orchestrator').map(async row => {
        if (row.role === 'Project Analyst') return hostAllowsProvider(host, row.provider) ? row
          : { ...row, provider: '-', model: '-', status: 'host-incompatible' };
        try {
          const route = await readTeamRoute({ role: row.role, cwd, homeDir, activeHost: host, admissionContract: 1 });
          return { ...row, provider: route.decision === 'ROUTED' ? route.provider : '-',
            model: route.decision === 'ROUTED' ? route.model.displayName ?? route.model.modelId : '-',
            status: route.decision === 'ROUTED' ? row.status : route.decision.toLowerCase(),
            ...(route.decision !== 'ROUTED' ? { reason: route.why } : {}) };
        } catch (error) { return { ...row, provider: '-', model: '-', status: 'unavailable', reason: error.message }; }
      }));
      team = withComposition(team, strategy, composition);
      // Read-only exposure of the automatic re-form log (for the T9 pane and scripts).
      const { pending: proposal } = strategy.status === 'active' ? await readPendingProposal(deps, homeDir, cwd) : { pending: null };
      result = { ok: true, action, strategyStatus: statusOf(strategy), team, suggestedMasterOrchestrator, ...(host.id ? { host } : {}),
        composition: publicComposition(composition),
        ...(proposal ? { pendingProposal: { proposalId: proposal.proposalId, source: proposal.source } } : {}),
        reform: { latest: reformLog.entries.at(-1) ?? null, entries: reformLog.entries, announced: !pendingReform },
        ...(teamSelection ? { teamSelection } : {}), ...(officialTeam ? { officialTeam } : {}) };
      if (pendingReform && options.json !== true) reformLine = [reformNoticeLine(pendingReform), ...(pendingReform.manualAssignments?.dropped ?? []).map(m => `Manual assignment not kept: ${m.role}, ${m.model}: ${m.reason}. The seat goes back to what formation produces.`)].join('\n');
      assignment = await assignmentGuidance({ deps, homeDir, cwd, strategy, options });
      if (assignment) result.unassigned = assignment.rows;
      const seats = reapprovalSeats(strategy);
      if (seats.length) {
        result.reapproval = { required: true, seats };
        reapprovalLine = formatReapprovalNotice(seats);
      }
    } else {
      // Approval preview needs only persisted assignments, not provider discovery.
      let service;
      const getService = async () => {
        if (service) return service;
        if (action === 'approve' && options.yes !== true) {
          service = { readSetup: async () => ({ strategy: await readStrategy(), knownCandidates: [], claudeEntitlement: {}, cursorAccess: {} }) };
        } else {
          const original = await (deps.getService ? deps.getService() : buildService(homeDir, deps.env ?? process.env,
            { mode: options.yes === true && ['analyze', 'approve'].includes(action) ? 'apply' : 'preview' }));
          service = Object.create(original);
          // Keep MCP's default catalog behavior unchanged. CLI choices use
          // unranked bootstrap-adapter inventory through preview and confirmation.
          service.readSetup = args => original.readSetup({ ...args, analystMode: 'manual' });
          service.readSetupAutomatic = args => original.readSetup(args);
          service.preflightProject = args => original.preflightProject({ ...args, analystMode: 'manual' });
          service.runBootstrapAnalysis = args => original.runBootstrapAnalysis({ ...args, projectGoal: options.goal ?? null,
            ...(options.timeoutMs == null ? {} : { timeoutMs: options.timeoutMs }) });
          // Preserve the shared service's migration-only role-tier validation.
          service.reapproveProjectStrategy = args => original.reapproveProjectStrategy(args);
          service.approveProjectStrategy = async args => {
            const approved = await original.approveProjectStrategy(args);
            if (approved?.ok === false) {
              approvalReasons = (Array.isArray(approved.reasons) ? approved.reasons : []).map(sanitizeReason).filter(Boolean);
              throw new ConversationOperationError('approval_blocked');
            }
            return approved;
          };
        }
        return service;
      };
      const ops = createConversationOperations({ cwd, getService });
      let analyzerKey;
      if (action === 'analyze' || action === 'analysts') {
        const facts = await (await getService()).readSetup({ cwd });
        const analysts = analystRows(facts);
        let unverified = unverifiedModels(facts);
        // The manual list hides unverified models. When it is empty, or the named model is not in it, read the unverified ones again.
        const readHidden = async () => {
          const reader = (await getService()).readSetupAutomatic;
          if (typeof reader !== 'function') return unverified;
          try { return unverifiedModels(await reader({ cwd })); } catch { return unverified; }
        };
        if (analysts.length === 0 && unverified.length === 0) unverified = await readHidden();
        if (action === 'analysts' || !options.analyst) {
          if (action === 'analyze' && options.yes === true) throw new ConversationOperationError('analyzer_required');
          const emptyReason = analysts.length > 0 ? null : unverified.length > 0 ? 'access_unverified' : 'no_usable_provider';
          result = { ok: true, action, applied: false, analysts,
            ...(action === 'analyze' ? { message: pickAnalyst } : {}),
            ...(emptyReason ? { emptyReason } : {}), ...(emptyReason || unverified.length > 0 ? { unverified: publicUnverified(unverified) } : {}) };
          let emptyLine = '';
          if (emptyReason && options.json !== true) {
            const { cause, verify } = await describeEmptyAnalysts(result);
            emptyLine = `\nNo analyst is available: ${cause}.${verify ? ` To check it: ${verify}` : ' Run kairo team providers to see what is missing.'}`;
          }
          log(options.json ? JSON.stringify(result) : analystTable(analysts) + emptyLine + (action === 'analyze' ? `\n${pickAnalyst}` : ''));
          return result;
        }
        const selection = String(options.analyst);
        const matches = analysts.filter(a => a.modelId === selection || a.candidateKey === selection);
        const selected = matches.length === 1 ? matches[0]
          : matches.length === 0 && /^[1-9]\d*$/.test(selection) ? analysts[Number(selection) - 1] : null;
        if (!selected) {
          if (unverified.length === 0) unverified = await readHidden();
          const held = unverified.find(m => m.modelId === selection || m.candidateKey === selection);
          if (held) {
            const failure = new ConversationOperationError('analyst_access_unverified');
            failure.detail = `Access to ${held.modelId} (${held.provider}) is not verified, so it cannot run as the analyst yet. To check it: ${VERIFY_COMMAND}. ${await verifyAccessConsumption(unverified)}`.trim();
            throw failure;
          }
          throw new ConversationOperationError('analyst_unknown');
        }
        analyzerKey = selected.candidateKey;
      }
      const plan = await ops.planSetup({ action: action === 'analyze' ? 'run_analysis' : 'approve_team', analyzerKey });
      if (plan.decision !== 'READY') throw new ConversationOperationError(plan.reasonCode);
      if (reanalysis) return await finishReanalysis({ options, cwd, strategy, plan, ops, service: await getService(), log });
      if (options.yes !== true) {
        result = { ok: true, action, applied: false, spend: plan.spend, strategyStatus: statusOf(strategy),
          ...(action === 'analyze' ? { analyst: plan.change.initialAnalyzer } : { team: rowsOf(strategy), warnings: plan.warnings }) };
      } else {
        const applied = await (action === 'analyze' ? ops.runAnalysis : ops.approveTeam)({ confirmationTarget: plan.confirmationTarget });
        result = { ok: true, applied: true, ...applied, action,
          strategyStatus: applied.strategyStatus === 'active' ? 'approved' : applied.strategyStatus };
        if (action === 'analyze') {
          const gapWarnings = evidenceGapWarnings((await readStrategy())?.projectTeam);
          if (gapWarnings.length) result.evidenceGapWarnings = gapWarnings;
        }
      }
    }
    let human;
    if (action === 'show') {
      const header = result.host
        ? `Host: ${result.host.id} (${result.host.source})\nOrchestrator: your current session model (HOST, as selected in your session)`
        : orchestratorLine(strategy);
      const forecast = strategy.phasePlan ? phaseSummary(forecastView(strategy.phasePlan, seatCompositionOf(strategy)), (deps.now ?? Date.now)(), { conditional: true }) : '';
      const notes = [result.host ? [...new Set(result.team.map(row => row.reason).filter(Boolean))].join('\n') : '',
        forecast ? `${result.host ? 'Shared-team forecast (not a host route): ' : ''}${forecast}` : ''].filter(Boolean).join('\n');
      const proposalNote = result.pendingProposal
        ? `Pending team proposal ${result.pendingProposal.proposalId} (source ${result.pendingProposal.source}); the approved team stays until you approve.\n${proposalCommands(result.pendingProposal.proposalId)}` : '';
      const blockedNote = result.team.filter(row => row.blockedReason).map(row => `${row.role}: ${row.blockedReason}`).join('\n');
      const gapNote = result.team.filter(row => row.evidenceGap).map(row => row.evidenceGap.kind === 'unmeasured'
        ? `${row.role}: no evidence source measures ${row.evidenceGap.capability}; seat not backed by evidence in it`
        : `${row.role}: evidence gap in ${row.evidenceGap.capability}: ${row.evidenceGap.reason}`).join('\n');
      const standardNote = result.team.filter(row => row.standard).map(row => `${row.role}: standard team list ${row.standard.version} (${row.standard.generatedAt}); seat not backed by evidence`).join('\n');
      const manualNote = result.team.filter(row => row.capability === 'unverified').map(row => `${row.role}: capability unverified for ${row.model}. You assigned it manually; no capability evaluation exists for this role and it gives no capability credit.`).join('\n');
      const assignNote = options.json ? '' : assignmentLines(assignment, strategy);
      const { formatMasterSection } = await import('./default-preset.js');
      const selectionLines = teamSelection ? officialTeamLines(teamSelection, officialTeam, true) : [];
      human = [reformLine, reapprovalLine, ...selectionLines, header, ...formatMasterSection(result.suggestedMasterOrchestrator), table(result.team), blockedNote, gapNote, standardNote, manualNote, provisionalNote(seatCompositionOf(strategy)), assignNote, notes, proposalNote, formatProposalEvidence(printableProposal(strategy))].filter(Boolean).join('\n');
    }
    else if (!result.applied && action === 'analyze') {
      const goal = options.goal ? `Goal: ${options.goal}` : 'No project goal given. Add --goal "TEXT" or .kairo/goal.md.';
      human = `Analyze a sanitized snapshot of this project: ${cwd}\n${goal}\nAnalyst: ${result.analyst.model} (${result.analyst.provider}). This spends provider usage.\nPreview only. Run kairo team analyze --analyst ${result.analyst.modelId}${options.goal ? ` --goal ${JSON.stringify(options.goal)}` : ''} --yes to create a draft team.`;
    }
    else if (!result.applied) human = `${strategy.reapprovalRequired ? 'Re-approve this migrated team (saves the v2 role ids)' : 'Approve this draft team'}:\n${table(result.team)}\n${result.warnings.length ? result.warnings.join('\n') + '\n' : ''}Preview only. Run kairo team approve --yes.${strategy.proposal ? `\n${formatProposalEvidence(printableProposal(strategy))}` : ''}`;
    else human = action === 'analyze' ? [...(result.evidenceGapWarnings ?? []), 'Draft team created. Run kairo team show, then kairo team approve --yes.'].join('\n') : 'Team approved. Run kairo team roles init --yes.';
    log(options.json ? JSON.stringify(result) : human);
    if (reformLine) await markReformAnnounced(homeDir, cwd, pendingReform);
    return result;
  } catch (error) {
    const code = stage === 'project' ? 'no_project' : error.code ?? `${action}_failed`;
    const detail = error instanceof ConversationOperationError ? error.detail : null;
    const timeoutMessage = code === 'analyst_timeout'
      ? `Team analyze failed: the analyst did not finish within ${error.timeoutMs / 1000} seconds. Retry with a longer limit using --timeout SECONDS, or pick another analyst with kairo team analysts.` : null;
    const result = { ok: false, action, code, error: timeoutMessage ?? (code === 'analyst_access_unverified' ? error.detail : null) ?? nextSteps[code] ?? `Team ${action} failed${detail ? `: ${detail}` : ''}. Run kairo team show or kairo doctor.`,
      ...(detail ? { detail } : {}),
      ...(code === 'analyst_timeout' ? { timeoutMs: error.timeoutMs } : {}),
      ...(code === 'approval_blocked' ? { reasons: approvalReasons } : {}) };
    log(options.json ? JSON.stringify(result) : [result.error, ...(result.reasons ?? [])].join('\n'));
    process.exitCode = 1;
    return result;
  }
}
