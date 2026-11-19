// kairo.effective-launch/v1: recommended, requested, reported and served are four different identities, never merged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEffectiveLaunch, EFFECTIVE_LAUNCH_SCHEMA, SELECTION_MODES, REASSIGNMENT_CODES, REASSIGNMENT_PROVENANCES, EFFECTIVE_LAUNCH_WARNINGS,
} from '../src/global/team/effective-launch.js';
import { buildRoutingTrace } from '../src/global/team/routing-trace.js';

const EX = '11111111-1111-4111-8111-111111111111';
const AT = '2026-11-19T10:00:00.000Z';
const deepFreeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
const quota = tier => ({ observedAt: AT, stale: false, providers: { claude: { tier, windows: [] } }, attribution: 'none' });

// A hook launch row as the trace stores it today: selected is the recommendation, effectiveLaunch is what the host was told to run.
const hookLaunch = (extra = {}) => ({
  schema: 'kairo.routing-trace/v2', at: AT, traceId: EX, executionId: EX, role: 'Builder', agent: 'team-builder', source: 'hook',
  selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', selectionReason: 'best fit',
  routingDecision: { kind: 'valid', code: 'ROUTE', reason: null },
  effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' },
  requestedModelId: 'claude-opus-4-7', dispatchedModelAlias: 'sonnet', observedModelId: null, identityStatus: 'unverified',
  quotaSnapshot: quota('CONSERVE'), ...extra,
});
// The observation row of the same traceId after the subagent stopped: its effectiveLaunch already names the observed model.
const observation = (observedModelId, extra = {}) => hookLaunch({
  source: 'observation', observedModelId, identityStatus: 'mismatch', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: observedModelId, evidence: 'confirmed' }, ...extra,
});
const ledgerLaunch = (extra = {}) => ({ at: AT, role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'launch', executionId: EX, ...extra });
const ledgerOutcome = (extra = {}) => ({ at: AT, role: 'Builder', agent: 'team-builder', adapterId: 'claude', modelId: 'sonnet', source: 'outcome', executionId: EX, status: 'completed', ...extra });

test('the record carries the schema, the four identities apart and no consumption field', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch()] });
  assert.equal(record.schema, 'kairo.effective-launch/v1');
  assert.equal(EFFECTIVE_LAUNCH_SCHEMA, record.schema);
  assert.equal(record.executionId, EX);
  assert.deepEqual([record.role, record.agent, record.at], ['Builder', 'team-builder', AT]);
  assert.equal(record.recommended.provider, 'claude');
  assert.equal(record.recommended.modelId, 'claude-opus-4-7');
  assert.equal(record.recommended.reasonCode, 'ROUTE');
  assert.deepEqual(record.recommended.evidenceRefs, [`routing-trace:${EX}`]);
  assert.equal(record.requested.provider, 'claude');
  assert.equal(record.requested.modelId, 'sonnet');
  assert.equal(record.requested.alias, true);
  assert.equal(record.requested.resolvedAliasVersion, null);
  assert.deepEqual(record.reported, { ids: [], sources: [] });
  assert.equal(record.served.id, null);
  assert.equal('consumption' in record, false);
  assert.equal(record.legacy, true);
});

test('the owner rule: a quota reassignment recommended opus -> requested sonnet -> reported claude-sonnet-5-5 is matched, never a mismatch', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch(), observation('claude-sonnet-5-5')], ledgerRows: [ledgerLaunch(), ledgerOutcome()] });
  assert.equal(record.recommended.modelId, 'claude-opus-4-7');
  assert.equal(record.requested.modelId, 'sonnet');
  assert.equal(record.requested.resolvedAliasVersion, 'claude-sonnet-5-5');
  assert.deepEqual(record.reported.ids, ['claude-sonnet-5-5']);
  assert.deepEqual(record.reported.sources, ['message']);
  assert.equal(record.identity.status, 'matched');
  assert.equal(record.identity.source, 'message');
  assert.equal(record.identity.confidence, 'client_reported');
  assert.deepEqual(record.requested.reassignment, { from: 'claude-opus-4-7', to: 'sonnet', reasonCode: 'pacing_downgrade', tier: 'CONSERVE', provenance: 'inferred_from_trace' });
  const codes = record.warnings.map(w => w.code);
  assert.ok(codes.includes('recommended_ne_requested'));
  assert.ok(codes.includes('reassignment_inferred'));
  assert.ok(codes.includes('host_bootstrap_alias'));
  assert.equal(codes.includes('requested_ne_reported'), false);
  assert.equal(record.selectionMode, 'host_bootstrap_alias');
});

test('a CRITICAL tier is a pacing downgrade too; a HEALTHY tier leaves the difference unexplained, never invented', () => {
  const critical = buildEffectiveLaunch({ traceRows: [hookLaunch({ quotaSnapshot: quota('CRITICAL') })] });
  assert.equal(critical.requested.reassignment.reasonCode, 'pacing_downgrade');
  assert.equal(critical.requested.reassignment.tier, 'CRITICAL');
  const healthy = buildEffectiveLaunch({ traceRows: [hookLaunch({ quotaSnapshot: quota('HEALTHY') })] });
  assert.equal(healthy.requested.reassignment, null);
  assert.ok(healthy.warnings.some(w => w.code === 'recommended_ne_requested'));
  const unknownQuota = buildEffectiveLaunch({ traceRows: [hookLaunch({ quotaSnapshot: 'unknown' })] });
  assert.equal(unknownQuota.requested.reassignment, null);
});

test('a real mismatch compares requested with reported and says so', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch({ quotaSnapshot: quota('HEALTHY') }), observation('claude-opus-4-7')] });
  assert.equal(record.identity.status, 'mismatch');
  assert.ok(record.warnings.some(w => w.code === 'requested_ne_reported'));
  assert.deepEqual(record.reported.ids, ['claude-opus-4-7']);
  assert.equal(record.requested.resolvedAliasVersion, null);
});

test('a reported family other than the requested one is a mismatch even under a pacing downgrade', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch(), observation('claude-haiku-4-5')] });
  assert.equal(record.identity.status, 'mismatch');
  assert.equal(record.requested.reassignment.reasonCode, 'pacing_downgrade');
});

test('identity is unverified without a report and without a concrete request', () => {
  assert.equal(buildEffectiveLaunch({ traceRows: [hookLaunch()] }).identity.status, 'unverified');
  assert.equal(buildEffectiveLaunch({ traceRows: [hookLaunch()] }).identity.confidence, 'none');
  const own = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedModel: 'agent-own', effectiveLaunch: { provider: 'claude', model: 'agent-own', evidence: 'requested' }, dispatchedModelAlias: null }), observation('claude-sonnet-5-5', { dispatchedModelAlias: null, effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'confirmed' }, selectedModel: 'agent-own' })] });
  assert.equal(own.identity.status, 'unverified');
});

test('selection modes: selector, host bootstrap alias and explicit', () => {
  assert.equal(buildEffectiveLaunch({ traceRows: [hookLaunch()] }).selectionMode, 'host_bootstrap_alias');
  // A caller that named the model is explicit and the difference is the caller's override.
  const caller = buildEffectiveLaunch({ traceRows: [hookLaunch({ routingDecision: { kind: 'caller_selected', code: null, reason: null } })] });
  assert.equal(caller.selectionMode, 'explicit');
  assert.equal(caller.requested.reassignment.reasonCode, 'explicit_model_overrode');
  assert.equal(caller.requested.reassignment.provenance, 'inferred_from_trace');
  // A kept hand-built agent records its own model as the selected one: that is not a Kairo recommendation.
  const kept = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedModel: 'sonnet', quotaSnapshot: quota('CONSERVE') })] });
  assert.equal(kept.selectionMode, 'explicit');
  assert.equal(kept.requested.reassignment, null);
  const agentOwn = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedModel: 'agent-own' })] });
  assert.equal(agentOwn.selectionMode, 'explicit');
  assert.equal(agentOwn.recommended, null);
  // A concrete model equal to the selected one on a hook row: the selector's own choice.
  const concrete = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', effectiveLaunch: { agent: 'kairo-codex', provider: 'codex', model: 'gpt-a', evidence: 'requested' }, dispatchedModelAlias: null })] });
  assert.equal(concrete.selectionMode, 'kairo_selector');
  assert.equal(concrete.requested.reassignment, null);
  assert.equal(concrete.warnings.some(w => w.code === 'host_bootstrap_alias'), false);
  // exec is a caller-supplied provider and model unless a governed directive decided it.
  const exec = row => ({ ...hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', effectiveLaunch: { agent: 'kairo-codex', provider: 'codex', model: 'gpt-a' }, dispatchedModelAlias: null }), source: 'exec', ...row });
  assert.equal(buildEffectiveLaunch({ traceRows: [exec({ routingDecision: { kind: 'caller_selected' } })] }).selectionMode, 'explicit');
  assert.equal(buildEffectiveLaunch({ traceRows: [exec({ routingClass: 'evidence', routingDecision: { kind: 'valid' }, directive: { consistent: true, credit: 'provisional', row: 'P12' } })] }).selectionMode, 'kairo_selector');
  assert.ok(SELECTION_MODES.every(mode => ['kairo_selector', 'host_bootstrap_alias', 'explicit'].includes(mode)));
});

test('a declared selection mode and reassignment of the ledger row are hook_declared and win over inference', () => {
  const record = buildEffectiveLaunch({
    traceRows: [hookLaunch()],
    ledgerRows: [ledgerLaunch({ selectionMode: 'kairo_selector', recommendedModelId: 'claude-opus-4-7', reassignmentCode: 'pacing_downgrade' })],
  });
  assert.equal(record.selectionMode, 'kairo_selector');
  assert.equal(record.requested.reassignment.provenance, 'hook_declared');
  assert.equal(record.requested.reassignment.reasonCode, 'pacing_downgrade');
  assert.equal(record.legacy, false);
  assert.equal(record.warnings.some(w => w.code === 'reassignment_inferred'), false);
  // An undeclared enum value is dropped, never trusted.
  const bad = buildEffectiveLaunch({ traceRows: [hookLaunch()], ledgerRows: [ledgerLaunch({ selectionMode: 'made_up', reassignmentCode: 'made_up' })] });
  assert.equal(bad.selectionMode, 'host_bootstrap_alias');
  assert.equal(bad.requested.reassignment.provenance, 'inferred_from_trace');
  assert.deepEqual(REASSIGNMENT_CODES, ['pacing_downgrade', 'provider_handover_exhausted', 'provider_handover_error', 'explicit_model_overrode']);
  assert.ok(REASSIGNMENT_PROVENANCES.includes('hook_declared') && REASSIGNMENT_PROVENANCES.includes('inferred_from_trace'));
});

test('an exec capacity switch recorded by the core is a provider handover with core provenance', () => {
  const record = buildEffectiveLaunch({
    traceRows: [{ ...hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', selectionReason: 'usage limit', routingDecision: { kind: 'caller_selected' }, quotaSnapshot: 'unknown',
      effectiveLaunch: { agent: 'kairo-claude', provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'confirmed' }, dispatchedModelAlias: null }), source: 'exec' }],
    ledgerRows: [ledgerLaunch({ adapterId: 'claude', modelId: 'claude-sonnet-5-5', agent: 'kairo-claude', switchedFrom: { adapterId: 'codex', modelId: 'gpt-a' }, reason: 'usage limit' })],
  });
  assert.equal(record.requested.reassignment.reasonCode, 'provider_handover_exhausted');
  assert.equal(record.requested.reassignment.provenance, 'core_recorded');
  assert.equal(record.requested.reassignment.from, 'gpt-a');
  assert.equal(record.selectionMode, 'kairo_selector');
});

test('a provider change without a recorded reason stays unexplained, and a handover is never an identity mismatch', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' }, quotaSnapshot: quota('HEALTHY') }), observation('claude-sonnet-5-5', { selectedProvider: 'codex', selectedModel: 'gpt-a', quotaSnapshot: quota('HEALTHY') })] });
  assert.equal(record.requested.reassignment, null);
  assert.equal(record.identity.status, 'matched');
  assert.ok(record.warnings.some(w => w.code === 'recommended_ne_requested'));
  const text = buildEffectiveLaunch({ traceRows: [hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', rejectionReasons: [{ provider: 'codex', model: 'gpt-a', reason: 'quota exhausted' }], quotaSnapshot: quota('HEALTHY') })] });
  assert.equal(text.requested.reassignment.reasonCode, 'provider_handover_exhausted');
  assert.equal(text.requested.reassignment.provenance, 'inferred_from_trace');
});

test('served is always null with client-reported wording, whatever the report says', () => {
  const host = buildEffectiveLaunch({ traceRows: [hookLaunch(), observation('claude-sonnet-5-5')] });
  assert.equal(host.served.id, null);
  assert.equal(host.served.confidence, 'none');
  assert.match(host.served.note, /client-reported/);
  assert.match(host.served.note, /not attested/);
  assert.match(host.identity.note, /client-reported/);
  assert.match(host.identity.note, /not a cryptographic attestation/);
  const codex = buildEffectiveLaunch({ traceRows: [{ ...hookLaunch({ selectedProvider: 'codex', selectedModel: 'gpt-a', effectiveLaunch: { provider: 'codex', model: 'gpt-a', evidence: 'confirmed' }, dispatchedModelAlias: null }), source: 'exec' }],
    ledgerRows: [ledgerOutcome({ adapterId: 'codex', modelId: 'gpt-a', exec: { state: 'completed', confirmedModel: null } })] });
  assert.equal(codex.served.id, null);
  assert.equal(codex.identity.status, 'unverified');
  // Even a forged served id in a row never reaches the record.
  const forged = buildEffectiveLaunch({ traceRows: [hookLaunch({ servedModelId: 'claude-opus-4-7', served: { id: 'x' } })] });
  assert.equal(forged.served.id, null);
});

test('missing pieces are null or absent, never fabricated (ledger only, trace only)', () => {
  const ledgerOnly = buildEffectiveLaunch({ ledgerRows: [ledgerLaunch()] });
  assert.equal(ledgerOnly.recommended, null);
  assert.equal(ledgerOnly.requested.modelId, 'sonnet');
  assert.equal(ledgerOnly.requested.reassignment, null);
  assert.deepEqual(ledgerOnly.reported, { ids: [], sources: [] });
  assert.equal(ledgerOnly.selectionMode, null);
  assert.equal(ledgerOnly.legacy, true);
  assert.equal(ledgerOnly.executionId, EX);
  assert.equal(ledgerOnly.outcome.status, null);
  assert.deepEqual(ledgerOnly.outcome.quality, { verdict: 'none', source: null });
  assert.equal(ledgerOnly.warnings.length, 0);
  const empty = buildEffectiveLaunch({});
  assert.equal(empty.executionId, null);
  assert.equal(empty.recommended, null);
  assert.equal(empty.requested, null);
  assert.equal(empty.identity.status, 'unverified');
});

test('rows of an unknown role keep their absent decision and claim nothing', () => {
  const record = buildEffectiveLaunch({ traceRows: [{ schema: 'kairo.routing-trace/v2', at: AT, traceId: EX, executionId: null, role: 'unknown', agent: 'team-researcher', source: 'hook',
    selectedProvider: null, selectedModel: null, routingDecision: { kind: 'absent', code: null, reason: 'unknown_agent' }, effectiveLaunch: { agent: 'team-researcher', provider: 'claude', model: null, evidence: 'unknown' }, quotaSnapshot: quota('CONSERVE') }] });
  assert.equal(record.role, 'unknown');
  assert.equal(record.executionId, EX);
  assert.equal(record.recommended, null);
  assert.equal(record.requested, null);
  assert.equal(record.selectionMode, null);
  assert.equal(record.requested, null);
  assert.equal(record.identity.status, 'unverified');
});

test('outcome joins the ledger status and the quality verdict by execution id; the latest verdict wins', () => {
  const record = buildEffectiveLaunch({
    traceRows: [hookLaunch()],
    ledgerRows: [ledgerLaunch(), ledgerOutcome({ status: 'failed' })],
    verdictRows: [{ at: '2026-11-19T10:05:00.000Z', source: 'verdict', executionId: EX, result: 'fail' }, { at: '2026-11-19T10:09:00.000Z', source: 'verdict', executionId: EX, result: 'pass' }, { at: '2026-11-19T10:20:00.000Z', source: 'verdict', executionId: 'other', result: 'fail' }],
  });
  assert.equal(record.outcome.status, 'failed');
  assert.deepEqual(record.outcome.quality, { verdict: 'pass', source: 'verdict' });
  const viaOutcome = buildEffectiveLaunch({ ledgerRows: [ledgerLaunch(), ledgerOutcome({ result: 'fail' })] });
  assert.deepEqual(viaOutcome.outcome.quality, { verdict: 'fail', source: 'outcome' });
  const traceOutcome = buildEffectiveLaunch({ traceRows: [hookLaunch(), hookLaunch({ source: 'outcome', outcome: 'completed' })] });
  assert.equal(traceOutcome.outcome.status, 'completed');
  assert.equal(buildEffectiveLaunch({ traceRows: [hookLaunch({ outcome: 'unknown' })] }).outcome.status, null);
});

test('reported ids come from observation rows and the ledger outcome, deduplicated, with their sources', () => {
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch(), observation('claude-sonnet-5-5')], ledgerRows: [ledgerLaunch(), ledgerOutcome({ observedModelId: 'claude-sonnet-5-5' }), ledgerOutcome({ observedModelId: 'claude-haiku-4-5' })] });
  assert.deepEqual(record.reported.ids, ['claude-sonnet-5-5', 'claude-haiku-4-5']);
  assert.deepEqual(record.reported.sources, ['message', 'unspecified']);
  assert.equal(record.identity.status, 'mismatch');
});

test('the builder never mutates its input and is deterministic', () => {
  const input = deepFreeze({ traceRows: [hookLaunch(), observation('claude-sonnet-5-5')], ledgerRows: [ledgerLaunch(), ledgerOutcome()], verdictRows: [] });
  assert.deepEqual(buildEffectiveLaunch(input), buildEffectiveLaunch(input));
});

test('warnings come from a fixed enum with fixed texts', () => {
  assert.deepEqual(Object.keys(EFFECTIVE_LAUNCH_WARNINGS).sort(), ['host_bootstrap_alias', 'reassignment_inferred', 'recommended_ne_requested', 'requested_ne_reported']);
  assert.match(EFFECTIVE_LAUNCH_WARNINGS.recommended_ne_requested, /recommended is not the executed model/i);
  const record = buildEffectiveLaunch({ traceRows: [hookLaunch(), observation('claude-opus-4-7')] });
  for (const warning of record.warnings) assert.equal(warning.text, EFFECTIVE_LAUNCH_WARNINGS[warning.code]);
});

test('the routing trace row carries the v1 record for a launch, built from the row itself, and the old identity fields keep their meaning', () => {
  const row = buildRoutingTrace({ source: 'hook', traceId: EX, executionId: EX, role: 'Builder', agent: 'team-builder', routingDecision: { kind: 'valid', code: 'ROUTE' },
    selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' },
    quotaSnapshot: { generatedAt: AT, stale: false, providers: { claude: { tier: 'CONSERVE', windows: [] } } } }, Date.parse(AT), { taskId: null, taskIdStatus: 'absent', executionId: EX });
  assert.equal(row.launchRecord.schema, 'kairo.effective-launch/v1');
  assert.equal(row.launchRecord.legacy, false);
  assert.equal(row.launchRecord.executionId, EX);
  assert.equal(row.launchRecord.recommended.modelId, 'claude-opus-4-7');
  assert.equal(row.launchRecord.requested.modelId, 'sonnet');
  assert.equal(row.launchRecord.requested.reassignment.reasonCode, 'pacing_downgrade');
  assert.equal(row.launchRecord.selectionMode, 'host_bootstrap_alias');
  assert.equal(row.launchRecord.identity.status, 'unverified');
  // Legacy semantics preserved for old consumers.
  assert.equal(row.requestedModelId, 'claude-opus-4-7');
  assert.equal(row.schema, 'kairo.routing-trace/v2');
});

test('the observation row keeps the requested alias, so the record is matched while the legacy field still reads mismatch', () => {
  const row = buildRoutingTrace({ source: 'observation', traceId: EX, executionId: EX, role: 'Builder', agent: 'team-builder', routingDecision: { kind: 'valid', code: 'ROUTE' },
    selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' },
    observedProvider: 'claude', observedModels: ['claude-sonnet-5-5'],
    quotaSnapshot: { generatedAt: AT, stale: false, providers: { claude: { tier: 'CRITICAL', windows: [] } } } }, Date.parse(AT), { taskId: null, taskIdStatus: 'absent', executionId: EX });
  assert.equal(row.identityStatus, 'mismatch');
  assert.equal(row.launchRecord.identity.status, 'matched');
  assert.equal(row.launchRecord.requested.modelId, 'sonnet');
  assert.equal(row.launchRecord.requested.resolvedAliasVersion, 'claude-sonnet-5-5');
  assert.deepEqual(row.launchRecord.reported.ids, ['claude-sonnet-5-5']);
});

test('a denied launch carries no launch record', () => {
  const row = buildRoutingTrace({ source: 'hook', routingDecision: { kind: 'denied', reason: 'no' }, effectiveLaunch: { evidence: 'unknown' } }, Date.parse(AT));
  assert.equal('launchRecord' in row, false);
});

test('declared selection mode and reassignment code of a trace payload are kept as hook declarations, an invalid one is dropped', () => {
  const base = { source: 'hook', traceId: EX, executionId: EX, role: 'Builder', routingDecision: { kind: 'valid' }, selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', effectiveLaunch: { provider: 'claude', model: 'sonnet', evidence: 'requested' } };
  const declared = buildRoutingTrace({ ...base, selectionMode: 'kairo_selector', reassignmentCode: 'pacing_downgrade' }, Date.parse(AT));
  assert.equal(declared.launchRecord.selectionMode, 'kairo_selector');
  assert.equal(declared.launchRecord.requested.reassignment.provenance, 'hook_declared');
  const bad = buildRoutingTrace({ ...base, selectionMode: 'nope', reassignmentCode: 'nope' }, Date.parse(AT));
  assert.equal(bad.launchRecord.selectionMode, 'host_bootstrap_alias');
});

// kairo.route-substitution/v1: a route that declares its own per-task replacement fills the reassignment with route_declared provenance.
const routeSubstitution = (over = {}) => ({
  schema: 'kairo.route-substitution/v1', approvedModel: { provider: 'codex', modelId: 'terra' }, selectedModel: { provider: 'claude', modelId: 'claude-sonnet-5-5' },
  cause: 'independent_review', class: 'task_dynamic', enablingPolicy: { id: 'independent-review-contract', summary: 'x' }, scope: { kind: 'this_task', persisted: false },
  reasonCode: 'independence_veto', evidence: [{ kind: 'builder_providers', providers: ['codex'] }], ...over
});
const substitutedLaunch = (extra = {}) => hookLaunch({
  selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5', quotaSnapshot: 'unknown',
  effectiveLaunch: { agent: 'team-reviewer', provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'requested' }, dispatchedModelAlias: null,
  requestedModelId: 'claude-sonnet-5-5', ...extra
});

test('a route-declared substitution fills the reassignment with route_declared provenance, the approved model and the cause', () => {
  assert.ok(REASSIGNMENT_PROVENANCES.includes('route_declared'));
  const record = buildEffectiveLaunch({ traceRows: [substitutedLaunch({ routeSubstitution: routeSubstitution() })] });
  assert.deepEqual(record.requested.reassignment, { from: 'terra', to: 'claude-sonnet-5-5', reasonCode: 'independent_review', tier: null, provenance: 'route_declared' });
  assert.equal(record.warnings.some(w => w.code === 'reassignment_inferred'), false);
  const fromInput = buildEffectiveLaunch({ traceRows: [substitutedLaunch()], routeSubstitution: routeSubstitution({ cause: 'distribution_rotation' }) });
  assert.equal(fromInput.requested.reassignment.provenance, 'route_declared');
  assert.equal(fromInput.requested.reassignment.reasonCode, 'distribution_rotation');
});

test('a route-declared substitution never overrides a hook declaration, an unfollowed route or an invalid record', () => {
  const declared = buildEffectiveLaunch({ traceRows: [substitutedLaunch({ routeSubstitution: routeSubstitution(), reassignmentCode: 'pacing_downgrade' })] });
  assert.equal(declared.requested.reassignment.provenance, 'hook_declared');
  // The launch did not follow the route (a different model ran): the declaration says nothing about that launch.
  const other = buildEffectiveLaunch({ traceRows: [substitutedLaunch({ routeSubstitution: routeSubstitution({ selectedModel: { provider: 'claude', modelId: 'claude-opus-4-7' } }) })] });
  assert.notEqual(other.requested.reassignment?.provenance, 'route_declared');
  for (const bad of [routeSubstitution({ schema: 'other' }), routeSubstitution({ cause: 'made_up' }), routeSubstitution({ approvedModel: null }), 'text']) {
    const record = buildEffectiveLaunch({ traceRows: [substitutedLaunch({ routeSubstitution: bad })] });
    assert.notEqual(record.requested.reassignment?.provenance, 'route_declared', JSON.stringify(bad));
  }
});

test('the trace row persists a route substitution rebuilt from explicit fields only and the launch record reads it back', () => {
  const row = buildRoutingTrace({ source: 'hook', traceId: EX, executionId: EX, role: 'Reviewer', agent: 'team-reviewer', routingDecision: { kind: 'valid', code: 'ROUTE' },
    selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5', effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', agent: 'team-reviewer', evidence: 'requested' },
    routeSubstitution: { ...routeSubstitution(), prompt: 'PRIVATE', evidence: [{ kind: 'builder_providers', providers: ['codex'], secret: 'sk-x' }], enablingPolicy: { id: 'independent-review-contract', summary: 'x', extra: 1 } } }, Date.parse(AT));
  assert.deepEqual(Object.keys(row.routeSubstitution).sort(), ['approvedModel', 'cause', 'class', 'enablingPolicy', 'reasonCode', 'schema', 'scope', 'selectedModel']);
  assert.deepEqual(row.routeSubstitution.enablingPolicy, { id: 'independent-review-contract' });
  assert.deepEqual(row.routeSubstitution.scope, { kind: 'this_task', persisted: false });
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE|sk-x/);
  assert.equal(row.launchRecord.requested.reassignment.provenance, 'route_declared');
  const absent = buildRoutingTrace({ source: 'hook', routingDecision: { kind: 'valid' }, selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5', routeSubstitution: { schema: 'nope' }, effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', evidence: 'requested' } }, Date.parse(AT));
  assert.equal('routeSubstitution' in absent, false);
});

test('the task-level independence block survives the trace row and the launch record, strictly validated (a forged block is dropped, the record stays)', () => {
  const block = { taskIndependent: true, teamIndependent: false, independenceBasis: 'task_authors_recorded', independenceStatus: 'verified' };
  const rowFor = independence => buildRoutingTrace({ source: 'hook', traceId: EX, executionId: EX, role: 'Reviewer', agent: 'team-reviewer', routingDecision: { kind: 'valid', code: 'ROUTE' },
    selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5', effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5', agent: 'team-reviewer', evidence: 'requested' },
    routeSubstitution: routeSubstitution({ independence }) }, Date.parse(AT));
  const kept = rowFor({ ...block, note: 'free text' });
  assert.deepEqual(kept.routeSubstitution.independence, block);
  assert.equal(kept.launchRecord.requested.reassignment.provenance, 'route_declared');
  const forged = rowFor({ ...block, independenceStatus: 'certified' });
  assert.equal('independence' in forged.routeSubstitution, false);
  assert.equal(forged.launchRecord.requested.reassignment.provenance, 'route_declared', 'the replacement itself is still reported');
  assert.doesNotMatch(JSON.stringify(kept), /free text/);
});
