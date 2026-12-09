import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fixture, tree } from './team-route-fixture.test.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { createConversationService } from '../src/global/team/service.js';
import { scoredModels } from './helpers/synthetic-evidence.js';

// The cached models and role pools carry benchmark evidence the scorer qualifies (03B: an approved seat is not a qualified model).
const scoredRoles = roles => Object.fromEntries(Object.entries(roles).map(([role, entry]) => [role, { ...entry, pool: scoredModels(entry.pool) }]));
const scoredInputs = f => ({ ...f.inputs, models: scoredModels(f.inputs.models), roles: scoredRoles(f.inputs.roles) });
const cacheScored = (f, changes = {}) => f.cache({ models: scoredModels(f.inputs.models), roles: scoredRoles(f.inputs.roles), ...changes });

for (const mode of ['fresh', 'pressured']) test(`CLI ${mode} cache equals T3 and writes nothing`, async t => {
  const f = await fixture(t);
  if (mode === 'pressured') f.inputs.providerCapacity.codex.quotaPaceFactor = 0.3;
  await cacheScored(f);
  const before = await tree(f.home);
  const started = performance.now();
  const result = f.cli('--role', 'Builder');
  t.diagnostic(`route call ${ (performance.now() - started).toFixed(2) } ms`);
  assert.equal(result.status, 0, result.stderr);
  const actual = JSON.parse(result.stdout);
  const expected = resolveProjectRoute({ role: 'Builder', strategy: f.strategy, ...scoredInputs(f), pool: scoredInputs(f).roles.Builder.pool, ledger: [], capacity: f.inputs.providerCapacity, now: Date.now() });
  const { effort, effortReason, containment, roleAgentName, ...routed } = actual; // effort is layered on the resolver output (S16); containment is the role's containment word (L11, null for Builder)
  assert.equal(effort, 'medium');
  assert.equal(containment, null);
  assert.equal(roleAgentName, 'kairo-builder'); // L2 U2 F3: the canonical role-agent name rides on the route
  assert.deepEqual(routed, { ...expected, agentName: 'team-builder-' + expected.provider });
  assert.deepEqual(await tree(f.home), before);
});
for (const mode of ['missing', 'old', 'approval', 'invalid']) test(`CLI ${mode} cache returns approved STALE without writes`, async t => {
  const f = await fixture(t);
  if (mode !== 'missing') await f.cache(mode === 'old' ? { generatedAt: Date.now() - 31 * 60000 } : mode === 'approval' ? { approvedAt: 'different' } : { generatedAt: 'bad' });
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'STALE');
  assert.deepEqual(route.model, f.model);
  assert.match(route.why, /kairo team route --refresh/);
  assert.deepEqual(await tree(f.home), before);
});
test('CLI unknown role and no approved team fail as JSON', async t => {
  const f = await fixture(t);
  for (const role of ['Unknown', 'Builder']) {
    if (role === 'Builder') {
      const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
      await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, status: 'suggested' });
    }
    const r = f.cli('--role', role);
    assert.notEqual(r.status, 0);
    assert.match(JSON.parse(r.stdout).message, role === 'Unknown' ? /unknown role/i : /approved team/i);
  }
});
test('refresh public CLI path uses snapshot and atomically publishes cache', async t => {
  const f = await fixture(t);
  const service = createConversationService({ homeDir: f.home, resolveRoot: async () => f.cwd, enableProviderProbes: true,
    listPlans: async () => [], recoverRuns: async () => {}, listRunRecords: async () => [],
    inspectExecutionAdapters: () => [], inspectEngramIntegration: () => ({}),
    readCodexUsage: async () => null, readClaudeUsage: async () => null, readOpenCodeUsage: async () => null,
    readCodexModels: async () => ({ models: [] }), readOpenCodeModels: async () => ({ models: [] }), readClaudeModels: () => ({ models: [] }), readCursorModels: async () => ({ models: [] }),
    readArtificialAnalysisModels: async () => ({ models: [] }), readClaudeEntitlementCache: async () => null,
    verifyClaudeSubscriptionAuth: async () => null, readCursorAccessCache: async () => null,
    readHuggingFaceLeaderboard: async () => ({ entries: [] }), readAgentSessionTelemetry: async () => null });
  const { runTeamRouteCli } = await import('../src/global/team/routing-input-cache.js');
  const outputs = [];
  await runTeamRouteCli({ cwd: f.cwd, refresh: true, json: true }, { homeDir: f.home, service, log: text => outputs.push(text) });
  const doc = JSON.parse(await readFile(f.path, 'utf8'));
  assert.equal(doc.approvedAt, f.strategy.approvedAt);
  assert.ok(Date.now() - doc.generatedAt < 5000);
  assert.ok(Array.isArray(doc.roles.Builder.pool));
  assert.deepEqual((await readdir(dirname(f.path))).sort(), ['project-strategy.json', 'routing-input-cache.json']);
  assert.equal(JSON.parse(outputs[0]).refreshed, true);
  // A second snapshot also maintains the cache through normal use.
  await service.snapshot({ cwd: f.cwd });
  assert.ok(JSON.parse(await readFile(f.path, 'utf8')).generatedAt >= doc.generatedAt);
});
test('help advertises role, cwd, json and explicit refresh', async t => {
  const f = await fixture(t);
  const r = f.cli('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /team route.*--role.*--cwd.*--json/);
  assert.match(r.stdout, /team route --refresh/);
});
test('persistent cache round-trips capability registry evidence and atomic replacement', async t => {
  const f = await fixture(t);
  const { createCapabilityRegistry } = await import('../src/global/intelligence/model-capability-registry.js');
  const { writeRoutingInputCache, readTeamRoute } = await import('../src/global/team/routing-input-cache.js');
  const { writeAtomicText } = await import('../src/global/runtime/write-atomic-json.js');
  const { rename } = await import('node:fs/promises');
  const registry = createCapabilityRegistry();
  const id = registry.registerIdentity('codex', 'gpt-a');
  registry.addEvidence(id, { metric: 'codingIndex', value: 95, source: 'fixture', verified: true });
  await cacheScored(f);
  const original = await readFile(f.path, 'utf8');
  let published = false;
  await writeRoutingInputCache(f.home, f.cwd, { ...scoredInputs(f), registry }, {
    writeAtomicText: (path, text) => writeAtomicText(path, text, { rename: async (temp, target) => {
      assert.equal(await readFile(target, 'utf8'), original);
      const staged = JSON.parse(await readFile(temp, 'utf8'));
      assert.equal(staged.registry[0].evidence[0].source, 'fixture');
      await rename(temp, target);
      published = true;
    } })
  });
  assert.equal(published, true);
  const route = await readTeamRoute({ homeDir: f.home, cwd: f.cwd, role: 'Builder' });
  assert.equal(route.decision, 'ROUTED');
  assert.deepEqual((await readdir(dirname(f.path))).sort(), ['project-strategy.json', 'routing-input-cache.json']);
});
test('fresh CLI route uses live run-store ledger without recovering dead runs', async t => {
  const f = await fixture(t);
  await cacheScored(f);
  const { createRunRecord, runRecordsToLedger } = await import('../src/global/runtime/run-store.js');
  const records = [{ runId: 'run_fixture', cwd: f.cwd, role: 'Builder', agentId: 'codex', model: 'gpt-a', state: 'running', pid: 99999999, startedAt: new Date().toISOString() }];
  await createRunRecord(f.home, records[0]);
  const before = await tree(f.home);
  const r = f.cli('--role', 'Builder');
  assert.equal(r.status, 0, r.stderr);
  const expected = resolveProjectRoute({ role: 'Builder', strategy: f.strategy, ...scoredInputs(f), pool: scoredInputs(f).roles.Builder.pool, ledger: runRecordsToLedger(records, { projectRoot: f.cwd, role: 'Builder' }), capacity: f.inputs.providerCapacity, now: Date.now() });
  assert.equal(expected.provider, 'claude');
  const { effort, effortReason, containment, roleAgentName, ...routed } = JSON.parse(r.stdout); // effort is layered on the resolver output (S16); containment is the role's containment word (L11, null for Builder)
  assert.ok(effort && effortReason);
  assert.equal(containment, null);
  assert.equal(roleAgentName, 'kairo-builder'); // L2 U2 F3: the canonical role-agent name rides on the route
  assert.deepEqual(routed, { ...expected, agentName: 'team-builder-claude' });
  assert.deepEqual(await tree(f.home), before);
});


for (const mode of ['objects', 'plain', 'stale']) test(`CLI agent resolves role with ${mode} without writes`, async t => {
  const f = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await mkdir(join(f.cwd, '.kairo'));
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Builder', agents: mode === 'plain' ? ['team-builder'] : [
    { name: 'team-builder', adapterId: 'claude' }, { name: 'team-builder-codex', adapterId: 'codex' }
  ] }] }));
  if (mode !== 'stale') await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--agent', 'team-builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  const normal = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.deepEqual(route, { ...normal, targetAgent: mode === 'plain' ? null : 'team-builder-codex', targetModel: normal.model.modelId });
  assert.equal(route.role, 'Builder');
  assert.equal(route.decision, mode === 'stale' ? 'STALE' : 'ROUTED');
  assert.deepEqual(await tree(f.home), before);
});

// kairo-router launched a Codex-host agent name ("explorer") inside Claude Code, where it does
// not exist; Sam's team-enforce hook then denied the launch.
test('claude-code host only gets a provider agent that exists as a Claude agent', async t => {
  const f = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await mkdir(join(f.cwd, '.kairo'));
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Builder', agents: [
    { name: 'team-builder', adapterId: 'claude' }, { name: 'builder', adapterId: 'codex' }
  ] }] }));
  await cacheScored(f);
  const normal = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(normal.provider, 'codex');
  const missing = JSON.parse(f.cli('--agent', 'team-builder', '--host', 'claude-code').stdout);
  assert.equal(missing.targetAgent, null);
  assert.equal(missing.targetModel, normal.model.modelId);
  await mkdir(join(f.home, '.claude', 'agents'), { recursive: true });
  await writeFile(join(f.home, '.claude', 'agents', 'builder.md'), '---\nname: builder\n---\n');
  assert.equal(JSON.parse(f.cli('--agent', 'team-builder', '--host', 'claude-code').stdout).targetAgent, 'builder');
  assert.equal(JSON.parse(f.cli('--agent', 'team-builder').stdout).targetAgent, 'builder');
  const { rm } = await import('node:fs/promises');
  await rm(join(f.home, '.claude', 'agents', 'builder.md'));
  await mkdir(join(f.cwd, '.claude', 'agents'), { recursive: true });
  await writeFile(join(f.cwd, '.claude', 'agents', 'builder.md'), '---\nname: builder\n---\n');
  assert.equal(JSON.parse(f.cli('--agent', 'team-builder', '--host', 'claude-code').stdout).targetAgent, 'builder');
});

test('CLI unknown agent returns a clear JSON error without writes', async t => {
  const f = await fixture(t);
  const before = await tree(f.home);
  const result = f.cli('--agent', 'missing-agent');
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).code, 'unknown_agent');
  assert.match(JSON.parse(result.stdout).message, /Unknown agent.*missing-agent/);
  assert.deepEqual(await tree(f.home), before);
});

test('CLI joins launch history and quota samples, rejects heavy Codex and explains admitted Claude read-only', async t => {
  const f = await fixture(t);
  const { appendLaunchRecord } = await import('../src/global/team/launch-ledger.js');
  const { usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const now = Date.now();
  const reset = now + 15 * 60000;
  f.inputs.roles.Builder.pool[1].utility = 1.99;
  for (const provider of ['codex', 'claude']) f.inputs.providerCapacity[provider] = {
    quotaRemainingPercent: provider === 'codex' ? 18 : 80,
    quotaWindows: [{ kind: '5h', remainingPercent: provider === 'codex' ? 18 : 80, resetsAt: reset },
      { kind: 'weekly', remainingPercent: 90, resetsAt: now + 86400000 }]
  };
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const at = now - (10 - 2 * i) * 60000;
    await appendLaunchRecord(f.home, f.cwd, { role: 'Builder', adapterId: 'codex', modelId: 'gpt-a' }, { now: () => at });
    for (const [timestamp, remainingPercent] of [[at - 1000, 90], [at + 1000, 60]]) samples.push({ provider: 'codex', window: '5h', timestamp, remainingPercent, resetsAt: reset });
  }
  const path = usageSamplesPath(f.home, 'codex');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, samples.map(row => JSON.stringify(row)).join('\n'));
  await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.provider, 'claude');
  assert.equal(route.admission.candidates[0].cost.fiveHourPercent, 30);
  assert.equal(route.admission.candidates[0].cost.withoutHistory, false);
  assert.match(route.why, /5h.*18.*30/);
  assert.deepEqual(await tree(f.home), before);
});
test('other-role recorded launches prevent same-role cost attribution', async t => {
  const f = await fixture(t);
  const { appendLaunchRecord } = await import('../src/global/team/launch-ledger.js');
  const { usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const now = Date.now();
  const reset = now + 15 * 60000;
  f.inputs.roles.Builder.pool[1].utility = 1.99;
  for (const provider of ['codex', 'claude']) f.inputs.providerCapacity[provider] = {
    quotaRemainingPercent: provider === 'codex' ? 18 : 80,
    quotaWindows: [{ kind: '5h', remainingPercent: provider === 'codex' ? 18 : 80, resetsAt: reset },
      { kind: 'weekly', remainingPercent: 90, resetsAt: now + 86400000 }]
  };
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const at = now - (10 - 2 * i) * 60000;
    await appendLaunchRecord(f.home, f.cwd, { role: 'Builder', adapterId: 'codex', modelId: 'gpt-a' }, { now: () => at });
    await appendLaunchRecord(f.home, f.cwd, { role: 'Explorer', adapterId: 'codex', modelId: 'gpt-a' }, { now: () => at + 100 });
    for (const [timestamp, remainingPercent] of [[at - 1000, 90], [at + 1000, 60]]) samples.push({ provider: 'codex', window: '5h', timestamp, remainingPercent, resetsAt: reset });
  }
  const path = usageSamplesPath(f.home, 'codex');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, samples.map(row => JSON.stringify(row)).join('\n'));
  await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.provider, 'claude');
  // The overlapping Explorer launches prevent attribution: no history, so the amount is unknown (stage 02 Unit 2: no 30% default), the
  // estimate names level 'none', and the codex candidate is judged by trusted availability only.
  const codex = route.admission.candidates.find(row => row.provider === 'codex');
  assert.equal(codex.cost.fiveHourPercent, null);
  assert.equal(codex.cost.withoutHistory, true);
  assert.deepEqual(codex.cost.provenance, { kind: 'estimate', level: 'none', samples: 0, tier: 'standard' });
  assert.match(route.why, /codex\/gpt-a: Admitted by availability: no task-cost history \(unknown amount\); 5h 18% and weekly 90% are available\./);
  assert.deepEqual(await tree(f.home), before);
});
// S3: frontier status comes from AA intelligence evidence (cutoff 54.5), never from price; levels below mirror the frozen reference pool.
const level = (intelligenceIndex, value) => ({ intelligenceIndex, codingIndex: value, gpqa: value / 100, hle: value / 100 });
const AA_EVIDENCE = { opus: level(58.4, 80), sonnet: level(54.2, 76), haiku: level(36.2, 60), astra: level(56.9, 85), luna: level(27.8, 55) };
test('a cached pool from before price bands never routes a light role to a demanding model', async t => {
  const f = await fixture(t);
  const priced = (adapterId, modelId, input, output) => ({ adapterId, modelId, accessMode: 'automatic', utility: 1, priceInputPerMTok: input, priceOutputPerMTok: output, ...AA_EVIDENCE[modelId] });
  const opus = priced('claude', 'opus', 4, 20), haiku = priced('claude', 'haiku', .1, .5);
  const astra = priced('codex', 'astra', 10, 50), luna = priced('codex', 'luna', .1, .5);
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Test Runner', model: opus, assignmentSource: 'recommended' }] });
  await f.cache({ roles: { "Test Runner": { pool: [opus, haiku, astra, luna] } }, models: [opus, haiku, astra, luna] });
  const result = f.cli('--role', 'Test Runner');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(['haiku', 'luna'].includes(JSON.parse(result.stdout).model.modelId), result.stdout);
});
test('cached route uses the project catalog tier and stays in the role band', async t => {
  const f = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const priced = (adapterId, modelId, input, output) => ({ adapterId, modelId, accessMode: 'automatic', utility: 1, priceInputPerMTok: input, priceOutputPerMTok: output, ...AA_EVIDENCE[modelId] });
  const opus = priced('claude', 'opus', 4, 20), haiku = priced('claude', 'haiku', .1, .5);
  const astra = priced('codex', 'astra', 10, 50), luna = priced('codex', 'luna', .1, .5);
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Test Runner', model: haiku, assignmentSource: 'recommended' }] });
  await mkdir(join(f.cwd, '.kairo'), { recursive: true });
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Test Runner', qualityFloor: 'demanding' }] }));
  await f.cache({ roles: { "Test Runner": { pool: [opus, haiku, astra, luna] } }, models: [opus, haiku, astra, luna] });
  const demanding = JSON.parse(f.cli('--role', 'Test Runner').stdout);
  // S1: Test Runner is a build role, so even a project-declared demanding quality floor never routes it into the demanding price band.
  assert.ok(['haiku', 'luna'].includes(demanding.model.modelId), JSON.stringify(demanding));
  assert.doesNotMatch(demanding.why, /price band/, 'S3: routing explains capability class, not price bands');
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [] }));
  await f.cache({ roles: { "Test Runner": { pool: [opus, haiku, astra] } }, models: [opus, haiku, astra, luna] });
  // Codex has a light model (Luna) in the catalog: the band rules over the cached pool, so Codex routes to Luna and never escalates to Astra.
  const route = JSON.parse(f.cli('--role', 'Test Runner').stdout);
  assert.equal(route.model.modelId, 'haiku', JSON.stringify(route));
  assert.doesNotMatch(route.why, /demanding band/);
  assert.equal(JSON.parse(f.cli('--role', 'Test Runner', '--provider', 'codex').stdout).model.modelId, 'luna');
});
// S21 supersedes S3 for the design-cell lead: the migrated Planner is Technical Lead, so a provider whose only pooled model is frontier has no qualified route.
test('cached lead route never uses the provider frontier model; no price-band substitution is stated (S21)', async t => {
  const f = await fixture(t);
  const priced = (adapterId, modelId, input, output) => ({ adapterId, modelId, accessMode: 'automatic', utility: 1, priceInputPerMTok: input, priceOutputPerMTok: output, ...AA_EVIDENCE[modelId] });
  const sonnet = priced('claude', 'sonnet', 2, 10), haiku = priced('claude', 'haiku', .1, .5), opus = priced('claude', 'opus', 4, 20);
  const astra = priced('codex', 'astra', 10, 50), luna = priced('codex', 'luna', .1, .5);
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Planner', model: sonnet, assignmentSource: 'recommended' }] });
  await f.cache({ roles: { Planner: { pool: [sonnet, astra] } }, models: [haiku, sonnet, opus, luna, astra] });
  const route = JSON.parse(f.cli('--role', 'Planner', '--provider', 'codex').stdout);
  assert.equal(route.decision, 'ERROR');
  assert.equal(route.code, 'unqualified_provider');
  assert.equal(route.model, undefined);
  assert.doesNotMatch(route.message, /light band|demanding band|price band/);
  // F5: the message says what is wrong (no admitted model), not that a model is 'qualified'; the error code stays pinned.
  assert.match(route.message, /No codex model is admitted for Technical Lead/);
  assert.doesNotMatch(route.message, /No qualified/);
});

// Seed account observations so the public route exercises task admission, not only distribution.
async function u3Usage(f) {
  const { usageSamplesPath } = await import('../src/global/observability/usage-samples.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const path = usageSamplesPath(f.home, 'codex');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ provider: 'codex', window: '5h', timestamp: Date.now(), remainingPercent: 80, resetsAt: Date.now() + 3600000 }) + '\n');
}
function u3Capacity(remainingPercent) {
  return { quotaRemainingPercent: remainingPercent, quotaWindows: [
    { kind: '5h', remainingPercent, resetsAt: Date.now() + 3600000 },
    { kind: 'weekly', remainingPercent, resetsAt: Date.now() + 86400000 }
  ] };
}

// S1/S14: admission must try a qualified catalog alternative beyond the narrowed role pool before WAIT.
test('U3 tries both providers and every qualified band alternative before WAIT', async t => {
  const f = await fixture(t);
  const evidence = { intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8 };
  f.inputs.models.forEach(model => Object.assign(model, evidence));
  const spare = { ...f.inputs.models[1], modelId: 'claude-sonnet-1-7' };
  f.inputs.models.push(spare);
  f.inputs.modelEntitlement = { claude: { 'claude-haiku-1-1': { status: 'denied', reason: 'subscription excludes model' } } };
  f.inputs.providerCapacity = { codex: u3Capacity(0), claude: u3Capacity(80) };
  await u3Usage(f);
  await f.cache();
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.equal(route.model.modelId, 'claude-sonnet-1-7');
});

// S6: every refused alternative must explain its provider, model and rejection category in JSON and prose.
test('U3 WAIT exposes exhausted, unqualified, outside-band and entitlement rejections', async t => {
  const f = await fixture(t);
  const evidence = { intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8 };
  f.inputs.models.forEach(model => Object.assign(model, evidence));
  f.inputs.models.push({ ...f.model, modelId: 'weak', codingIndex: 1, gpqa: .01, hle: .01 });
  f.inputs.models.push({ ...f.inputs.models[1], modelId: 'claude-opus-1-8', intelligenceIndex: 60 });
  f.inputs.modelEntitlement = { claude: { 'claude-haiku-1-1': { status: 'denied', reason: 'subscription excludes model' } } };
  f.inputs.providerCapacity = { codex: u3Capacity(0), claude: u3Capacity(80) };
  await u3Usage(f);
  await f.cache();
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  for (const [provider, model, reason] of [ ['codex', 'gpt-a', 'exhausted'], ['claude', 'claude-haiku-1-1', 'not entitled'],
    ['codex', 'weak', 'unqualified'], ['claude', 'claude-opus-1-8', 'outside band'] ]) {
    assert.ok(route.rejections?.some(row => row.provider === provider && row.model === model && row.reason === reason), JSON.stringify(route));
    assert.ok(route.why.includes(provider + '/' + model + ': ' + reason), route.why);
  }
});

// S1: account observations with unknown current quotas must not turn approved roles into WAIT unknown.
test('U3 unknown quotas retain chosen in-band models for every approved role', async t => {
  const f = await fixture(t);
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  const roles = ['Builder', 'Explorer', 'Test Repro Runner', 'Documenter'];
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: roles.map(role => ({ role, model: f.model, assignmentSource: 'recommended' })) });
  f.inputs.roles = Object.fromEntries(roles.map(role => [role, { pool: [...f.inputs.models] }]));
  f.inputs.providerCapacity = { codex: {}, claude: {} };
  await u3Usage(f);
  await cacheScored(f);
  for (const role of roles) {
    const result = f.cli('--role', role);
    assert.equal(result.status, 0, result.stderr);
    const route = JSON.parse(result.stdout);
    assert.equal(route.decision, 'ROUTED', role + ': ' + route.why);
    assert.equal(route.model.modelId, f.model.modelId);
    assert.doesNotMatch(route.why, /Rejected:.*unknown/);
  }
});

// S14/U2: fresh CLI processes reuse a persisted quota snapshot within 30 minutes without probes or writes.
test('U3 fresh CLI reuses 29-minute persisted quota across processes', async t => {
  const f = await fixture(t);
  f.inputs.providerCapacity = { codex: u3Capacity(0), claude: u3Capacity(80) };
  await u3Usage(f);
  await cacheScored(f, { generatedAt: Date.now() - 29 * 60000 });
  const before = await tree(f.home);
  for (let i = 0; i < 2; i++) {
    const result = f.cli('--role', 'Builder');
    assert.equal(result.status, 0, result.stderr);
    const route = JSON.parse(result.stdout);
    assert.equal(route.decision, 'ROUTED');
    assert.equal(route.provider, 'claude');
    assert.match(route.why, /80/);
  }
  assert.deepEqual(await tree(f.home), before);
});

// S14 control: known exhaustion of every compatible candidate must still WAIT with a real reset.
test('U3 truly exhausted pool still waits', async t => {
  const f = await fixture(t);
  f.inputs.providerCapacity = { codex: u3Capacity(0), claude: u3Capacity(0) };
  await u3Usage(f);
  await cacheScored(f);
  const result = f.cli('--role', 'Builder');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.provider, null);
  assert.ok(route.admission.waitUntil > Date.now());
});

// S16: kairo team route --json returns effort and its reason for the routed role.
test('route returns the role effort with its reason', async t => {
  const f = await fixture(t);
  await cacheScored(f);
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.effort, 'medium');
  assert.match(route.effortReason, /Builder effort medium/);
});

// S16: tight provider quota lowers the routed effort.
test('route lowers effort when the routed provider quota is tight', async t => {
  const f = await fixture(t);
  f.inputs.providerCapacity = { codex: { quotaRemainingPercent: 20 }, claude: { quotaRemainingPercent: 20 } };
  await cacheScored(f);
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.effort, 'low');
  assert.match(route.effortReason, /quota 20% left/);
});

// S16: a route whose provider has no quota data still routes, with effort from the role class alone.
test('route without quota data still routes', async t => {
  const f = await fixture(t);
  f.inputs.providerCapacity = { codex: {}, claude: {} };
  await cacheScored(f);
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.effort, 'medium');
});
