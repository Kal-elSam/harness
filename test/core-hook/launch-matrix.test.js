// U5: the ordered predicate matrix P1 to P16 (with P12g and P13a) driven against the REAL core. Every directive in this
// file was produced by the real decideLaunch through the real `team route` function in a child process, in an isolated
// scratch HOME, HARNESS_HOME and TMPDIR outside the worktree, over real project state written with the product's own
// writers. Nothing here is a fixture directive. No model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { matrixWorld, BUILDER_TEAM, SOL, SONNET, V1, ACTIVE } from './helpers.js';

const { validateLaunchDirective, MATRIX, MATRIX_ROWS } = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const OUT = process.env.CORE_HOOK_MATRIX_OUT;
const record = (name, directive) => { if (OUT) appendFileSync(OUT, `${JSON.stringify({ name, row: directive.row, action: directive.action, reasonCode: directive.reasonCode, credit: directive.credit, traceClass: directive.traceClass, target: directive.target ?? null })}\n`); };
const hour = () => new Date(Date.now() + 3600_000).toISOString();

const REVIEWER = 'team-reviewer-codex'; // catalog agent of the Reviewer role (independentReview)
const task = { id: 'task-1' };
// MA30-A P12u: a Quality Lead seat the user assigned by hand to a model with no capability evaluation, acknowledged for exactly that role and model.
const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const ackSeat = async w => {
  const { readProjectStrategy, writeProjectStrategy } = await import('../../src/global/team/project-strategy-store.js');
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } })) });
  await w.writeCache({ models: [QL], roles: { 'Quality Lead': { pool: [QL] } } });
};
const cachedCodex = w => ({ provider: 'codex', state: 'confirmed', kind: 'exhaustion', origin: 'directive-1', projectKey: w.projectKey, sessionId: 's-1', expiresAt: hour() });

// One data table. `world` is the project the real core reads; `setup` writes real evidence with the product writers.
const ROWS = [
  { row: 'P3', name: 'gentle actor, original provider confirmed-exhausted', agent: 'review-risk', facts: { originalProvider: 'claude' }, setup: w => w.exhaust('claude', 'sonnet'),
    expect: { row: 'P3', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER' } },
  { row: 'P4', name: 'gentle actor without a task marker', agent: 'jd-judge-a', facts: { originalProvider: 'claude' },
    expect: { row: 'P4', action: 'keep', reasonCode: 'GENTLE_NAME_CLAIM' } },
  { row: 'P4', name: 'review-* actor whose task identity is UNLINKED (not found)', agent: 'review-risk', facts: { originalProvider: 'claude', task: { id: 'no-such-task' } },
    expect: { row: 'P4', action: 'keep', reasonCode: 'GENTLE_NAME_CLAIM' } },
  { row: 'P5', name: 'review-* actor, task identity unreadable (corrupt record)', agent: 'review-risk', facts: { originalProvider: 'claude', task }, setup: w => w.breakTask(),
    expect: { row: 'P5', action: 'deny', reasonCode: 'ADMISSION_UNAVAILABLE' } },
  { row: 'P5', name: 'declared review operation, task identity unreadable', agent: REVIEWER, facts: { originalProvider: 'claude', task }, setup: w => w.breakTask(),
    expect: { row: 'P5', action: 'deny', reasonCode: 'ADMISSION_UNAVAILABLE' } },
  { row: 'P6', name: 'linked Reviewer, explicit model the core cannot map', agent: REVIEWER, facts: { originalProvider: 'claude', model: 'mystery-model-x', task },
    expect: { row: 'P6', action: 'deny', reasonCode: 'MODEL_UNREPRESENTABLE' } },
  { row: 'P7', name: 'non-linked Builder, explicit model the core cannot map', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex', model: 'mystery-model-x' },
    expect: { row: 'P7', action: 'keep', reasonCode: 'MODEL_UNREPRESENTABLE', ledger: 'continuity' } },
  { row: 'P9', name: 'linked Reviewer, scorer failed (stale routing inputs)', agent: REVIEWER, facts: { originalProvider: 'claude', task }, setup: w => w.writeCache({ generatedAt: 1 }),
    expect: { row: 'P9', action: 'deny', reasonCode: 'ELIGIBILITY_FAILURE' } },
  { row: 'P10', name: 'linked Reviewer, every qualified provider wrote for the task', agent: REVIEWER, facts: { originalProvider: 'claude', task },
    setup: async w => { await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet'); }, expect: { row: 'P10', action: 'deny', reasonCode: 'WAIT_FOR_INDEPENDENT_REVIEW' } },
  { row: 'P10', name: 'mixed sets: all qualified S5-excluded and one exhausted gives P10 before P11', agent: REVIEWER, facts: { originalProvider: 'claude', task },
    setup: async w => { await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet'); await w.exhaust('claude', 'sonnet'); },
    expect: { row: 'P10', action: 'deny', reasonCode: 'WAIT_FOR_INDEPENDENT_REVIEW' } },
  { row: 'P10', name: 'gentle review actor whose original provider wrote for the task', agent: 'review-risk', facts: { originalProvider: 'codex', task },
    setup: w => w.writer('codex', 'sol'), expect: { row: 'P10', action: 'deny', reasonCode: 'WAIT_FOR_INDEPENDENT_REVIEW' } },
  { row: 'P11', name: 'linked Reviewer, eligible empty because the only qualified provider is exhausted', world: { pools: { Reviewer: [SONNET] } }, agent: REVIEWER,
    facts: { originalProvider: 'claude', task }, setup: w => w.exhaust('claude', 'sonnet'), expect: { row: 'P11', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER' } },
  { row: 'P11', name: 'mixed sets: S5-excluded codex plus exhausted claude', agent: REVIEWER, facts: { originalProvider: 'claude', task },
    setup: async w => { await w.writer('codex', 'sol'); await w.exhaust('claude', 'sonnet'); }, expect: { row: 'P11', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER' } },
  { row: 'P12g', name: 'gentle review actor, original eligible: keep, never redirect, no credit (S20)', agent: 'review-risk', facts: { originalProvider: 'claude', task },
    setup: w => w.writer('codex', 'sol'), expect: { row: 'P12g', action: 'keep', reasonCode: 'ROUTED_LINKED', credit: 'none', traceClass: 'governed-provisional' } },
  { row: 'P12', name: 'linked Reviewer redirected to the independent provider, provisional capped credit', agent: REVIEWER, facts: { originalProvider: 'codex', task },
    setup: w => w.writer('codex', 'sol'), expect: { row: 'P12', action: 'redirect', reasonCode: 'ROUTED_LINKED', credit: 'provisional', traceClass: 'governed-provisional', target: 'claude' } },
  { row: 'P12', name: 'Builder role with a review marker kind and a linked task is admission-bound', world: { team: BUILDER_TEAM }, agent: 'team-builder',
    facts: { originalProvider: 'codex', task: { id: 'task-1', kind: 'review' } }, setup: w => w.writer('codex', 'sol'), expect: { row: 'P12', action: 'redirect', credit: 'provisional', target: 'claude' } },
  { row: 'P17', name: 'linked task, non-Reviewer agent unknown to the project role catalog: deny, no credit', agent: 'no-such-agent', facts: { originalProvider: 'codex', task },
    expect: { row: 'P17', action: 'deny', reasonCode: 'NO_AUTHORIZED_ROUTE', ledger: 'none', traceClass: 'denied' } },
  { row: 'P17', name: 'linked task, catalog agent whose role has no model in the approved team (B3k): deny', agent: 'team-builder', facts: { originalProvider: 'codex', task },
    expect: { row: 'P17', action: 'deny', reasonCode: 'NO_AUTHORIZED_ROUTE', ledger: 'none', traceClass: 'denied' } },
  { row: 'P12u', name: 'linked Quality Lead through an acknowledged manual seat with capability unverified, row declared: redirect to the seat, recorded, no credit', world: { team: [['Quality Lead', QL]], pools: { 'Quality Lead': [QL] } },
    agent: 'kairo-quality-lead', facts: { originalProvider: 'codex', task, rows: ['P12u'] }, setup: async w => { await ackSeat(w); await w.writer('claude', 'sonnet'); },
    expect: { row: 'P12u', action: 'redirect', reasonCode: 'ROUTED_UNVERIFIED_OVERRIDE', credit: 'none', traceClass: 'operational', ledger: 'operational', target: 'codex' } },
  { row: 'P13', name: 'non-linked, exhaustion source unreadable: keep, no redirect', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex' },
    setup: w => w.breakLedger(), expect: { row: 'P13', action: 'keep', reasonCode: 'EXHAUSTION_UNKNOWN', ledger: 'continuity' } },
  { row: 'P13a', name: 'non-linked, source unreadable, known restriction on the original: deny', world: { team: BUILDER_TEAM }, agent: 'team-builder',
    facts: w => ({ originalProvider: 'codex', sessionId: 's-1', cachedRestrictions: [cachedCodex(w)] }), setup: w => w.breakLedger(), expect: { row: 'P13a', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER' } },
  { row: 'P14', name: 'non-linked Builder routed operationally, no credit', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex' },
    expect: { row: 'P14', action: 'redirect', reasonCode: 'ROUTED_OPERATIONAL', credit: 'none', traceClass: 'operational', ledger: 'operational' } },
  { row: 'P14', name: 'non-linked Builder whose original provider is exhausted is redirected', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex' },
    setup: w => w.exhaust('codex', 'sol'), expect: { row: 'P14', action: 'redirect', target: 'claude' } },
  { row: 'P15', name: 'non-linked, scorer unavailable, original healthy: keep', agent: 'team-builder', facts: { originalProvider: 'codex' },
    expect: { row: 'P15', action: 'keep', reasonCode: 'CONTINUITY_KEEP', ledger: 'continuity' } },
  { row: 'P16', name: 'non-linked, scorer unavailable, original exhausted: deny', agent: 'team-builder', facts: { originalProvider: 'codex' }, setup: w => w.exhaust('codex', 'sol'),
    expect: { row: 'P16', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER' } },
];

for (const c of ROWS) {
  test(`${c.row}: ${c.name}`, async () => {
    const w = await matrixWorld(`mx-${c.row}`, c.world);
    if (c.setup) await c.setup(w);
    const run = w.directive(c.agent, typeof c.facts === 'function' ? c.facts(w) : c.facts);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const d = run.json;
    assert.equal(d.schema, 'kairo.launch-directive/v1');
    assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
    assert.equal(d.row, c.expect.row, JSON.stringify(d));
    assert.equal(d.action, c.expect.action);
    if (c.expect.reasonCode) assert.equal(d.reasonCode, c.expect.reasonCode);
    assert.equal(d.credit.selection, c.expect.credit ?? 'none');
    assert.equal(d.credit.independence, c.expect.credit ?? 'none');
    if (c.expect.traceClass) assert.equal(d.traceClass, c.expect.traceClass);
    if (c.expect.ledger) assert.equal(d.routing.ledger, c.expect.ledger);
    if (c.expect.target) assert.equal(d.target?.provider, c.expect.target);
    assert.equal(d.target !== undefined, d.action === 'redirect', 'a target appears on redirect only');
    // The stamps are the core's: protocol, project key, expiry after issue.
    assert.equal(d.stamps.protocolVersion, V1);
    assert.match(d.stamps.projectKey, /^[0-9a-f]{16}$/);
    assert.ok(Date.parse(d.stamps.expiresAt) > Date.parse(d.stamps.issuedAt));
    record(`${c.row}: ${c.name}`, d);
  });
}

test('coverage: the table exercises every matrix row the core can decide (P1 and P2 are channel rows, P8 is the in-process fault test)', () => {
  const covered = new Set(ROWS.map(c => c.row));
  for (const id of MATRIX_ROWS) if (id !== 'P8') assert.ok(covered.has(id), `row ${id} has a real-core case`);
});

test('credit is a property of the row: only P12 grants provisional credit, never above provisional, selection and independence apart', () => {
  for (const [id, rule] of Object.entries(MATRIX)) assert.equal(rule.credit, id === 'P12' ? 'provisional' : 'none', id);
});

test('routing class and credit are separate fields: operational and continuity rows never carry credit or an evidence class', async () => {
  const w = await matrixWorld('mx-split', { team: BUILDER_TEAM });
  const op = w.directive('team-builder', { originalProvider: 'codex' }).json;
  assert.equal(op.routing.ledger, 'operational');
  assert.equal(op.credit.selection, 'none');
  assert.ok(!['linked', 'governed-provisional'].includes(op.routing.ledger) && !['linked', 'governed-provisional'].includes(op.traceClass));
});

// ---- Attempt kinds change inputs, never rules.
const ATTEMPTS = [
  { name: 'P12', agent: REVIEWER, facts: { originalProvider: 'codex', task }, setup: w => w.writer('codex', 'sol'), row: 'P12' },
  { name: 'P10', agent: REVIEWER, facts: { originalProvider: 'claude', task }, setup: async w => { await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet'); }, row: 'P10' },
  { name: 'P14', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex' }, row: 'P14' },
  { name: 'P15', agent: 'team-builder', facts: { originalProvider: 'codex' }, row: 'P15' },
];
for (const a of ATTEMPTS) {
  for (const kind of ['initial', 'handover', 'fallback', 'retry']) {
    test(`attempt kind ${kind} reaches the same row as initial: ${a.name}`, async () => {
      const w = await matrixWorld(`mx-att-${a.name}-${kind}`, a.world);
      if (a.setup) await a.setup(w);
      const handover = kind === 'initial' ? undefined : { priorProvider: 'other', priorModel: 'x', failureCategory: 'tool_error', attempt: 2, budget: 2 };
      const d = w.directive(a.agent, { ...a.facts, attemptKind: kind, ...(handover ? { handover } : {}) }).json;
      assert.equal(d.row, a.row, JSON.stringify(d));
      assert.equal(d.attempt.kind, kind);
      // Reviewers under an active contract get no automatic handover; other roles keep their policy.
      const reviewer = a.agent === REVIEWER;
      assert.equal(d.attempt.replacementAllowed, !(reviewer && kind === 'handover'));
      record(`attempt ${kind}: ${a.name}`, d);
    });
  }
}

test('handover after a capacity failure never selects the failed provider again (request-local restriction, Builder)', async () => {
  const w = await matrixWorld('mx-handover-capacity', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', { originalProvider: 'codex', attemptKind: 'handover', handover: { priorProvider: 'codex', priorModel: 'sol', failureCategory: 'capacity', attempt: 2, budget: 2 } }).json;
  assert.equal(d.row, 'P14');
  assert.equal(d.target.provider, 'claude');
  assert.ok(d.restrictions.confirmed.some(r => r.provider === 'codex' && r.source === 'attempt'));
});

// ---- Criterion 4: the core depends on declared facts only.
test('invented hook fields are ignored: credit, decision, sets and identity cannot be declared', async () => {
  const w = await matrixWorld('mx-invented', { team: BUILDER_TEAM });
  const plain = w.directive('team-builder', { originalProvider: 'codex' }).json;
  const forged = w.directive('team-builder', { originalProvider: 'codex', credit: 'provisional', independence: 'provisional', row: 'P12', decision: 'redirect', action: 'keep',
    eligible: ['claude'], qualified: ['claude'], taskIdStatus: 'linked', admissionBound: true, excludedProviders: [], identity: { state: 'linked' }, traceClass: 'governed-provisional' }).json;
  const strip = d => { const { id, stamps, ...rest } = d; return rest; };
  assert.deepEqual(strip(forged), strip(plain));
  assert.equal(forged.credit.selection, 'none');
});

test('a task marker that does not exist cannot be linked by declaration: identity is read by the core', async () => {
  const w = await matrixWorld('mx-identity');
  const d = w.directive(REVIEWER, { originalProvider: 'claude', task: { id: 'ghost-task' }, taskIdStatus: 'linked', identity: 'linked' }).json;
  assert.equal(d.identity.state, 'unlinked');
  assert.equal(d.credit.selection, 'none');
  assert.notEqual(d.row, 'P12');
});

test('a declared cached restriction can only restrict: expired, other-project and forged records never lift a marker or add authority', async () => {
  const w = await matrixWorld('mx-cached', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const lift = w.directive('team-builder', { originalProvider: 'codex', cachedRestrictions: [{ provider: 'codex', state: 'expired', expiresAt: hour() }] }).json;
  assert.deepEqual(lift.restrictions.confirmed.map(r => r.provider), ['codex'], 'a marker still restricts');
  assert.equal(lift.target.provider, 'claude');
  const other = w.directive('team-builder', { originalProvider: 'claude', cachedRestrictions: [{ provider: 'claude', state: 'confirmed', projectKey: 'ffffffffffffffff', expiresAt: hour() }] }).json;
  assert.ok(!other.restrictions.confirmed.some(r => r.provider === 'claude'), 'a restriction of another project is not valid here');
  const past = w.directive('team-builder', { originalProvider: 'claude', cachedRestrictions: [{ provider: 'claude', state: 'confirmed', expiresAt: new Date(Date.now() - 1000).toISOString() }] }).json;
  assert.ok(!past.restrictions.confirmed.some(r => r.provider === 'claude'), 'an expired restriction does not apply');
  const real = w.directive('team-builder', { originalProvider: 'claude', cachedRestrictions: [{ provider: 'claude', state: 'confirmed', expiresAt: hour() }] }).json;
  assert.ok(!real.restrictions.confirmed.some(r => r.provider === 'claude'), 'an unbound, unverifiable declaration is ignored');
  assert.equal(real.restrictions.ignored[0].reason, 'not_bound_to_this_project_and_session');
});

// ---- Channel rows: explicit envelopes, never a directive and never inferred.
test('P1 and the envelopes: inactive, disabled, not effective, corrupt and unsupported are explicit core answers', async () => {
  const w = await matrixWorld('mx-envelope');
  const facts = { originalProvider: 'claude' };
  const envelope = (run, state, detail) => { assert.equal(run.status, 0, run.stdout + run.stderr); assert.equal(run.json.schema, 'kairo.launch-envelope/v1'); assert.equal(run.json.state, state, JSON.stringify(run.json)); if (detail) assert.equal(run.json.detail, detail); assert.equal(run.json.action, undefined); return run.json; };
  await w.setContract({ ...ACTIVE, enabled: false });
  envelope(w.directive(REVIEWER, facts), 'contract_inactive', 'disabled');
  const { activation, ...configured } = ACTIVE;
  await w.setContract(configured);
  const pending = envelope(w.directive(REVIEWER, facts), 'contract_inactive', 'configured_not_effective');
  assert.deepEqual(pending.pendingConsumers, ['hook', 'team-exec', 'service-route']);
  await w.setContract({ ...ACTIVE, activation: { protocolVersions: [V1], consumers: ['team-exec'] } });
  envelope(w.directive(REVIEWER, facts), 'contract_inactive', 'configured_not_effective');
  await w.setContract('{not json');
  envelope(w.directive(REVIEWER, facts), 'contract_corrupt');
  await w.setContract({ ...ACTIVE, schema: 'other' });
  envelope(w.directive(REVIEWER, facts), 'contract_corrupt', 'unknown_schema');
  await w.setContract(ACTIVE);
  const unsupported = envelope(w.directive(REVIEWER, facts, { offered: 'kairo.launch-directive/v0' }), 'protocol_unsupported');
  assert.deepEqual(unsupported.supported, [V1]);
  assert.equal(w.directive(REVIEWER, facts, { offered: `kairo.launch-directive/v0,${V1}` }).json.schema, V1, 'a caller offering several versions negotiates v1');
});

test('an invalid request is a typed error with a non-zero exit, never a directive and never inactive', async () => {
  const w = await matrixWorld('mx-invalid');
  for (const facts of ['{not json', '[]', JSON.stringify({ originalProvider: 'claude', attemptKind: 'teleport' }), JSON.stringify({ originalProvider: 'Bad Provider!' }), JSON.stringify({ task: { id: '' } })]) {
    const run = w.directive(REVIEWER, facts);
    assert.equal(run.status, 1, facts);
    assert.equal(run.json.decision, 'ERROR');
    assert.equal(run.json.code, 'invalid_launch_facts');
    assert.equal(run.json.state, undefined);
  }
});

test('the real bin/kairo.js parses the negotiation flags, and team exec denies before any spawn', async () => {
  const w = await matrixWorld('mx-bin-exec', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  assert.equal(w.directive('team-builder', { originalProvider: 'codex' }).json.row, 'P16');
  const { spawnSync } = await import('node:child_process');
  const { KAIRO_BIN, coreEnv } = await import('./helpers.js');
  // S11: the core decides a governed launch once, at the hand-over (task-stash), and exec only runs the attempt it names. The real CLI denies there.
  const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', 'task-stash', '--provider', 'codex', '--model', 'sol', '--role', 'Builder', '--cwd', w.dirs.project],
    { cwd: w.dirs.project, env: coreEnv(w.dirs), input: 'Kairo-Execution-Id: 11111111-2222-4333-8444-555555555555\nwork', encoding: 'utf8', timeout: 60000 });
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /kairo: Launch denied \(WAIT_FOR_AVAILABLE_PROVIDER, P16\): nothing was launched\.$/m);
});
