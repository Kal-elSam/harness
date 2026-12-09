import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { harness } from './helpers/setup-harness.js';
import { tree } from './team-route-fixture.test.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { parseArgs } from '../src/cli.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';

async function setup(t) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const outputs = [];
  const run = async (teamAction, extra = {}) => {
    const { runTeamCli } = await import('../src/global/team/team-cli.js');
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, {
        homeDir: h.home, env: {}, getService: () => h.service, log: text => outputs.push(text)
      });
      return { result, output: outputs.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  return { ...h, run, recommended: (await h.ops.setup()).analyzers.find(a => a.recommended && a.available) };
}

test('analyze preview explains project, analyst and usage; writes and executes nothing', async t => {
  const h = await setup(t);
  const before = [await tree(h.home), await tree(h.root)];
  const p = await h.run('analyze', { analyst: h.recommended.modelId });
  assert.equal(p.exitCode, 0);
  assert.equal(p.result.applied, false);
  assert.match(p.output, /sanitized.*project/i);
  assert.ok(p.output.includes(`${h.recommended.model} (${h.recommended.provider})`));
  assert.match(p.output, /spends provider usage/);
  assert.match(p.output, /kairo team analyze --analyst .* --yes/);
  assert.equal(h.counts.analyze, 0);
  assert.equal(h.counts.startRun, 0);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
});

test('analyze --yes executes injected analyst once, persists draft, show lists draft read-only', async t => {
  const h = await setup(t);
  const p = await h.run('analyze', { yes: true, json: true, analyst: h.recommended.modelId });
  assert.equal(p.exitCode, 0);
  assert.equal(h.counts.analyze, 1);
  assert.deepEqual(h.analyzed, [h.recommended.candidateKey]);
  assert.equal(JSON.parse(p.output).strategyStatus, 'draft');
  assert.equal((await readProjectStrategy(h.home, h.root)).status, 'suggested');
  const before = await tree(h.home);
  const shown = await h.run('show');
  assert.match(shown.output, /Role\s+Model\s+Provider\s+Status/);
  assert.match(shown.output, /Explorer.*draft/);
  const json = await h.run('show', { json: true });
  assert.equal(JSON.parse(json.output).strategyStatus, 'draft');
  assert.ok(json.result.team.every(r => r.role && r.model && r.provider && r.status === 'draft'));
  assert.deepEqual(await tree(h.home), before);
  assert.equal(h.counts.analyze, 1);
});

test('approve preview changes nothing; --yes validates, approves and route reads the team', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const before = await tree(h.home);
  const preview = await h.run('approve');
  assert.match(preview.output, /approve.*draft/i);
  assert.match(preview.output, /Explorer/);
  assert.match(preview.output, /kairo team approve --yes/);
  assert.deepEqual(await tree(h.home), before);
  assert.equal(preview.result.applied, false);
  const approved = await h.run('approve', { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  assert.equal(JSON.parse(approved.output).strategyStatus, 'approved');
  assert.equal((await readProjectStrategy(h.home, h.root)).status, 'active');
  assert.equal((await readTeamRoute({ cwd: h.root, homeDir: h.home, role: 'Explorer' })).provider, 'codex');
  assert.equal((await h.run('show', { json: true })).result.team[0].status, 'approved');
  assert.equal(h.counts.analyze, 1);
});

test('approval validation failure remains failure and leaves draft unchanged', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const draft = await readProjectStrategy(h.home, h.root);
  await writeProjectStrategy(h.home, h.root, { ...draft, orchestrator: null });
  const before = await tree(h.home);
  const p = await h.run('approve', { yes: true, json: true });
  assert.equal(p.exitCode, 1);
  assert.equal(JSON.parse(p.output).ok, false);
  assert.equal(p.result.code, 'approval_blocked');
  assert.match(p.result.error, /kairo team show/);
  assert.deepEqual(await tree(h.home), before);
});

test('missing draft and missing project give one-line next commands and JSON errors', async t => {
  const h = await setup(t);
  for (const action of ['show', 'approve']) {
    const p = await h.run(action);
    assert.equal(p.exitCode, 1);
    assert.match(p.output, /No draft team yet.*kairo team analyze/);
    assert.equal(p.output.split('\n').length, 1);
  }
  const plain = await mkdtemp(join(tmpdir(), 'team-no-project-'));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await mkdir(join(plain, 'empty'));
  for (const teamAction of ['analyze', 'show', 'approve']) {
    const p = await h.run(teamAction, { cwd: plain, json: true });
    assert.equal(p.exitCode, 1);
    assert.equal(JSON.parse(p.output).code, 'no_project');
    assert.match(p.result.error, /--cwd/);
  }
});

test('JSON previews expose machine shapes but never need copied confirmation tokens', async t => {
  const h = await setup(t);
  const analysis = await h.run('analyze', { json: true, analyst: h.recommended.modelId });
  assert.equal(analysis.result.action, 'analyze');
  assert.equal(analysis.result.applied, false);
  assert.equal(analysis.result.spend, true);
  assert.equal(analysis.result.analyst.provider, h.recommended.provider);
  assert.equal('confirmationTarget' in analysis.result, false);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const approval = await h.run('approve', { json: true });
  assert.equal(approval.result.action, 'approve');
  assert.equal(approval.result.applied, false);
  assert.equal(approval.result.strategyStatus, 'draft');
});

test('CLI dispatch exposes show, analyze/approve and manual-selection help without providers', async t => {
  const h = await setup(t);
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/kairo.js'), ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: h.home, HARNESS_HOME: h.home, XDG_CONFIG_HOME: join(h.home, '.config') }
  });
  const help = cli('help');
  assert.match(help.stdout, /Team setup/);
  assert.ok(help.stdout.includes('kairo team analysts'));
  assert.ok(help.stdout.includes('kairo team analyze --analyst MODEL --yes'));
  assert.match(help.stdout, /--timeout SECONDS.*default 600/);
  for (const command of ['approve', 'roles init']) assert.ok(help.stdout.includes(`kairo team ${command} --yes`));
  for (const action of ['show', 'approve']) {
    const p = cli('team', action, '--cwd', h.root, '--json');
    assert.equal(p.status, 1);
    assert.equal(JSON.parse(p.stdout).code, 'no_strategy');
  }
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const before = await tree(h.home);
  const shown = cli('team', 'show', '--cwd', h.root, '--json');
  assert.equal(shown.status, 0, `${shown.stderr}\n${shown.stdout}`);
  assert.equal(JSON.parse(shown.stdout).strategyStatus, 'draft');
  assert.deepEqual(await tree(h.home), before);
});

// The real service catalog joins scored and unscored inventory. API billing
// metadata is fixture data, not inferred from benchmark prices.
async function analystFixture(t) {
  const h = await setup(t);
  const api = { adapterId: 'codex', modelId: 'api-model', candidateKey: 'codex::api-model',
    displayName: 'API Model', accessType: 'API key', estimatedAnalysisCost: '$0.02', entitlement: 'not_applicable' };
  h.modelIntelligence.unscoredModels.push(api,
    { ...api, modelId: 'another-model', candidateKey: 'codex::another-model', estimatedAnalysisCost: null },
    { ...api, adapterId: 'unsupported', modelId: 'not-executable', candidateKey: 'unsupported::not-executable' });
  h.modelIntelligence.unscoredModels.push(
    { ...api, adapterId: 'opencode-go', modelId: 'go-model', candidateKey: 'opencode-go::go-model', accessType: 'subscription' },
    { ...api, adapterId: 'cursor', modelId: 'cursor-model', candidateKey: 'cursor::cursor-model', accessType: 'subscription', entitlement: 'allowed' });
  h.modelIntelligence.eligibility['opencode-go'] = { ok: true };
  h.modelIntelligence.eligibility.cursor = { ok: true };
  h.modelIntelligence.providerCapacity = { codex: { quotaRemainingPercent: 75 } };
  return h;
}

test('analysts lists every executable scored and unscored model, access, cost and quota without writes', async t => {
  const h = await analystFixture(t);
  const before = [await tree(h.home), await tree(h.root)];
  const p = await h.run('analysts');
  assert.equal(p.exitCode, 0);
  assert.match(p.output, /Number\s+Model\s+Provider\s+Access\s+Estimated cost\s+Quota tier/);
  assert.match(p.output, /api-model.*codex.*API key.*\$0.02.*HEALTHY/);
  assert.match(p.output, /claude-opus-3-5.*subscription.*unknown.*unknown/);
  const json = await h.run('analysts', { json: true });
  assert.deepEqual(json.result.analysts.map(a => a.modelId), ['claude-opus-3-5', 'another-model', 'api-model', 'codex-model']);
  assert.deepEqual(JSON.parse(json.output).analysts.map(a => a.number), [1, 2, 3, 4]);
  assert.equal(h.counts.analyze, 0);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
});

test('analyze without analyst lists choices; --yes refuses with no runner or writes', async t => {
  const h = await analystFixture(t);
  const before = [await tree(h.home), await tree(h.root)];
  const listing = await h.run('analysts');
  const preview = await h.run('analyze');
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.output, listing.output + '\nPick one with kairo team analyze --analyst MODEL.');
  const refused = await h.run('analyze', { yes: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.output, 'Pick one with kairo team analyze --analyst MODEL.');
  assert.equal(h.counts.analyze, 0);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
});

for (const [selection, expected] of [['api-model', 'codex::api-model'], ['3', 'codex::api-model']]) {
  test(`analyze explicit analyst ${selection} runs exactly that model once`, async t => {
    const h = await analystFixture(t);
    const applied = await h.run('analyze', { yes: true, analyst: selection });
    assert.equal(applied.exitCode, 0, applied.output);
    assert.deepEqual(h.analyzed, [expected]);
    const strategy = await readProjectStrategy(h.home, h.root);
    assert.equal(strategy.bootstrapAnalyst.modelId, expected.split('::')[1]);
    assert.equal(strategy.bootstrapAnalystSelectionSource, 'manual');
  });
}

test('unknown analyst refuses in one line pointing to analysts without effects', async t => {
  const h = await analystFixture(t);
  const before = [await tree(h.home), await tree(h.root)];
  for (const analyst of ['missing-model', '999', '0', 'go-model', 'cursor-model']) {
    const p = await h.run('analyze', { yes: true, analyst });
    assert.equal(p.exitCode, 1);
    assert.match(p.output, /kairo team analysts/);
    assert.equal(p.output.split('\n').length, 1);
  }
  assert.equal(h.counts.analyze, 0);
  assert.deepEqual([await tree(h.home), await tree(h.root)], before);
});

test('CLI parses analysts and explicit analyst IDs and row numbers', () => {
  assert.equal(parseArgs(['team', 'analysts', '--json']).options.teamAction, 'analysts');
  assert.equal(parseArgs(['team', 'analyze', '--analyst', 'api-model']).options.analyst, 'api-model');
  assert.equal(parseArgs(['team', 'analyze', '--analyst=3']).options.analyst, '3');
});

async function draftWithProposal(t) {
  const h = await setup(t);
  await h.run('analyze', { analyst: h.recommended.modelId, yes: true });
  // The harness analysis already carries a real proposal; strip it to get the pre-S13 shape.
  const { proposal: _generated, ...strategy } = await readProjectStrategy(h.home, h.root);
  await writeProjectStrategy(h.home, h.root, strategy);
  const base = (await h.run('show')).output;
  const proposal = { schema: 'kairo.project-proposal/v1', status: 'suggested',
    cells: [{ id: 'data', name: 'Data', source: 'proposed', seats: ['Data Builder'], evidence: ['db: 3 files, 3 changes (feat 2, fix 1)'] }],
    seats: [{ role: 'Data Builder', cell: 'Data', source: 'proposed', specialties: [{ name: 'data', skill: null, missingSkill: true, evidence: ['db: 3 files'] }], evidence: [] }],
    dropped: [{ role: 'Documenter', cell: 'implementation', reason: 'no documentation work mapped' }] };
  return { h, base, strategy, proposal };
}

test('S13 team show and the approve preview print the proposal evidence before approval', async t => {
  const { h, strategy, proposal } = await draftWithProposal(t);
  await writeProjectStrategy(h.home, h.root, { ...strategy, proposal });
  for (const action of ['show', 'approve']) {
    const out = (await h.run(action)).output;
    assert.match(out, /Proposed cells and seats/);
    assert.match(out, /Data cell \(extra cell proposed/);
    assert.match(out, /db: 3 files, 3 changes/);
    assert.match(out, /Documenter: no documentation work mapped/);
  }
});

test('S13 team show and approve preview are unchanged for a strategy without a proposal', async t => {
  const { h, base, strategy, proposal } = await draftWithProposal(t);
  assert.ok(!('proposal' in strategy));
  assert.doesNotMatch(base, /Proposed cells/);
  const preview = (await h.run('approve')).output;
  assert.doesNotMatch(preview, /Proposed cells/);
  await writeProjectStrategy(h.home, h.root, { ...strategy, proposal });
  const withProposal = (await h.run('show')).output;
  assert.ok(withProposal.startsWith(base), 'the proposal only appends to the previous output');
  await writeProjectStrategy(h.home, h.root, strategy);
  assert.equal((await h.run('show')).output, base);
});

// MA30: analyst availability and approval failures explain themselves.
const catalogModel = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}:${modelId}`, adapterId, modelId,
  available: false, selectable: true, accessVerified: false, cause: 'access_unknown', ...extra });
async function runWithCatalog(t, models, teamAction, extra = {}) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const { runTeamCli } = await import('../src/global/team/team-cli.js');
  const outputs = [];
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    const getService = () => ({ readSetup: async () => ({ knownCandidates: [], providerCapacity: {}, analystCatalog: { models } }) });
    const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService, log: text => outputs.push(text) });
    return { result, output: outputs.at(-1), exitCode: process.exitCode };
  } finally { process.exitCode = before; }
}
// The refresh probes the whole Claude catalog, whatever the models' cached state.
import { readClaudeModels } from '../src/global/observability/claude-models.js';
const CATALOG_SIZE = (readClaudeModels().models ?? []).filter(m => m.id).length;
const COST = `About to verify ${CATALOG_SIZE} Claude models: models your plan denies cost $0; allowed ones cost about one cent each.`;

test('MA30 R1 analysts with no available model says access is not verified, how many models of which provider, in text and JSON', async t => {
  const models = [catalogModel('claude', 'opus-x'), catalogModel('claude', 'sonnet-x')];
  const text = await runWithCatalog(t, models, 'analysts');
  assert.equal(text.exitCode, 0);
  assert.match(text.output, /No analyst is available: model access is not verified for 2 claude models/);
  assert.match(text.output, /kairo team verify-access --refresh/);
  assert.ok(text.output.includes(COST), text.output);
  const json = JSON.parse((await runWithCatalog(t, models, 'analysts', { json: true })).output);
  assert.equal(json.ok, true);
  assert.deepEqual(json.analysts, []);
  assert.equal(json.emptyReason, 'access_unverified');
  assert.deepEqual(json.unverified, [{ modelId: 'opus-x', provider: 'claude' }, { modelId: 'sonnet-x', provider: 'claude' }]);
});

test('MA30 R1 analysts with no usable provider says so; a listed analyst adds no field', async t => {
  const none = await runWithCatalog(t, [catalogModel('claude', 'opus-x', { selectable: false, cause: 'provider_unavailable' })], 'analysts');
  assert.match(none.output, /No analyst is available: no usable provider was found\. Run kairo team providers/);
  const noneJson = JSON.parse((await runWithCatalog(t, [], 'analysts', { json: true })).output);
  assert.equal(noneJson.emptyReason, 'no_usable_provider');
  assert.deepEqual(noneJson.unverified, []);
  const listed = await runWithCatalog(t, [catalogModel('codex', 'gpt-x', { available: true, accessVerified: true, cause: null })], 'analysts', { json: true });
  assert.deepEqual(Object.keys(JSON.parse(listed.output)), ['ok', 'action', 'applied', 'analysts']);
  assert.doesNotMatch((await runWithCatalog(t, [catalogModel('codex', 'gpt-x', { available: true, accessVerified: true, cause: null })], 'analysts')).output, /No analyst/);
});

test('MA30 R2 analyze with a selectable but unverified model names the verification step and its consumption; an unknown model keeps the old message', async t => {
  const models = [catalogModel('claude', 'opus-x'), catalogModel('claude', 'sonnet-x')];
  const refused = await runWithCatalog(t, models, 'analyze', { analyst: 'opus-x', json: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.result.code, 'analyst_access_unverified');
  assert.match(refused.result.error, /Access to opus-x \(claude\) is not verified/);
  assert.match(refused.result.error, /kairo team verify-access --refresh/);
  assert.ok(refused.result.error.includes(COST), refused.result.error);
  const unknown = await runWithCatalog(t, models, 'analyze', { analyst: 'nope', json: true });
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.result.code, 'analyst_unknown');
  assert.equal(unknown.result.error, 'Unknown or unavailable analyst. Run kairo team analysts.');
});

test('MA30 R7 approve --yes that fails validation lists each reason, text and JSON, and leaves the draft unchanged', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const draft = await readProjectStrategy(h.home, h.root);
  await writeProjectStrategy(h.home, h.root, { ...draft, orchestrator: null });
  const before = await tree(h.home);
  const text = await h.run('approve', { yes: true });
  assert.equal(text.exitCode, 1);
  const lines = text.output.split('\n');
  assert.equal(lines[0], 'Team approval failed validation; draft unchanged. Run kairo team show.');
  assert.ok(lines.includes('Orchestrator assignment is missing.'), text.output);
  const json = await h.run('approve', { yes: true, json: true });
  assert.equal(json.result.code, 'approval_blocked');
  assert.equal(json.result.error, 'Team approval failed validation; draft unchanged. Run kairo team show.');
  assert.ok(Array.isArray(json.result.reasons) && json.result.reasons.includes('Orchestrator assignment is missing.'));
  assert.deepEqual(await tree(h.home), before);
});

test('MA30 R7 team show prints a blocked seat reason next to that role and nothing for other drafts', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const base = (await h.run('show')).output;
  assert.doesNotMatch(base, /blocked/i);
  const draft = await readProjectStrategy(h.home, h.root);
  const [first, ...rest] = draft.projectTeam;
  await writeProjectStrategy(h.home, h.root, { ...draft, projectTeam: [{ ...first, model: null, assignmentState: 'blocked', reason: 'No model passed the evaluation floor.' }, ...rest] });
  const shown = await h.run('show');
  assert.match(shown.output, new RegExp(`${first.role}: No model passed the evaluation floor\\.`));
  assert.equal(shown.result.team.find(row => row.role === first.role).blockedReason, 'No model passed the evaluation floor.');
});

// MA30 correction: the verification step is described by what it really probes, and approval output never carries raw provider text.

test('MA30-B5 the consumption statement counts the whole refresh set, not only the unverified models', async t => {
  assert.ok(CATALOG_SIZE > 2);
  // One model unverified, the others carry cached verdicts: the refresh still probes the whole catalog.
  const models = [catalogModel('claude', 'opus-x'), catalogModel('claude', 'sonnet-x', { available: true, accessVerified: true, cause: null })];
  const refused = await runWithCatalog(t, models, 'analyze', { analyst: 'opus-x', json: true });
  assert.match(refused.result.error, new RegExp(`About to verify ${CATALOG_SIZE} Claude models:`));
  assert.doesNotMatch(refused.result.error, /About to verify 1 Claude model:/);
  const empty = await runWithCatalog(t, [catalogModel('claude', 'opus-x')], 'analysts');
  assert.match(empty.output, new RegExp(`About to verify ${CATALOG_SIZE} Claude models:`));
  assert.match(empty.output, new RegExp(`one model call per model in the Claude catalog \\(${CATALOG_SIZE}\\)`));
});

const LEAK = ['org_8f3a91c2d0', 'dev.person@example.com', '/Users/kal-el/.claude/projects/x', 'req_0123456789abcdef', 'acct-77aa-31bc'];
const LEAKY_REASONS = [
  `Technical Lead: Unavailable — your Claude plan denies this model (organization ${LEAK[0]} denied for ${LEAK[1]} at ${LEAK[2]} request_id ${LEAK[3]})`,
  `Quality Lead: provider error for account ${LEAK[4]}: see https://console.example.com/org/${LEAK[0]}`
];
const expectNoLeak = text => { for (const secret of LEAK) assert.ok(!text.includes(secret), `${secret} leaked in: ${text}`); assert.ok(!text.includes('https://'), text); };

test('MA30-B6 a failed approval prints sanitized reasons in text and JSON', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const { runTeamCli } = await import('../src/global/team/team-cli.js');
  const blocked = Object.assign(Object.create(h.service), { approveProjectStrategy: async () => ({ ok: false, status: 'suggested', reasons: LEAKY_REASONS }) });
  const outputs = [];
  const before = process.exitCode;
  let result;
  try {
    for (const json of [false, true]) {
      result = await runTeamCli({ teamAction: 'approve', cwd: h.root, yes: true, json }, { homeDir: h.home, env: {}, getService: () => blocked, log: text => outputs.push(text) });
    }
  } finally { process.exitCode = before; }
  for (const output of outputs) { expectNoLeak(output); assert.match(output, /Technical Lead/); assert.match(output, /Quality Lead/); }
  assert.equal(result.code, 'approval_blocked');
  assert.equal(result.reasons.length, 2);
  expectNoLeak(JSON.stringify(result));
  assert.match(result.reasons[0], /^Technical Lead: Unavailable — your Claude plan denies this model/);
  assert.ok(result.reasons.every(reason => reason.length <= 200));
});

test('MA30-B6 team show prints a sanitized blocked seat reason in text and in blockedReason', async t => {
  const h = await setup(t);
  await h.run('analyze', { yes: true, analyst: h.recommended.modelId });
  const draft = await readProjectStrategy(h.home, h.root);
  const [first, ...rest] = draft.projectTeam;
  await writeProjectStrategy(h.home, h.root, { ...draft, projectTeam: [{ ...first, model: null, assignmentState: 'blocked', reason: LEAKY_REASONS[0] }, ...rest] });
  const shown = await h.run('show');
  expectNoLeak(shown.output);
  expectNoLeak(JSON.stringify(shown.result));
  assert.match(shown.output, new RegExp(`${first.role}: Unavailable`));
  assert.match(shown.result.team.find(row => row.role === first.role).blockedReason, /Unavailable/);
});

// R-b (T12c): when formation must keep a relative evidence gap seat, analyze says so at storage time.
async function gapSetup(t, { mark }) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: {
    recoverRuns: async () => {},
    writeProjectStrategy: async (home, root, next) => writeProjectStrategy(home, root, !mark ? next : {
      ...next, projectTeam: next.projectTeam.map((entry, index) => index === 0 ? { ...entry, evidenceGap: {
        role: entry.role, capability: 'terminalExecution', kind: 'relative',
        reason: `No usable terminalExecution evidence for this model, a primary capability of ${entry.role}.` } } : entry) })
  } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const { runTeamCli } = await import('../src/global/team/team-cli.js');
  const lines = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, env: {}, getService: () => h.service, log: text => lines.push(text) });
      return { result, output: lines.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(a => a.recommended && a.available);
  return { h, run, analyst };
}

test('analyze names every seat kept with an unavoidable evidence gap and says approval will be refused', async t => {
  const { h, run, analyst } = await gapSetup(t, { mark: true });
  const analyzed = await run('analyze', { yes: true, analyst: analyst.modelId });
  assert.equal(analyzed.exitCode, 0);
  const stored = await readProjectStrategy(h.home, h.root);
  const seat = stored.projectTeam[0];
  const warning = analyzed.output.split('\n').filter(line => line.startsWith('Evidence gap:'));
  assert.equal(warning.length, 1, 'one line per gap seat');
  assert.ok(warning[0].includes(seat.role));
  assert.match(warning[0], /terminalExecution/);
  assert.match(warning[0], /kairo team approve will be refused until the gap is resolved or you acknowledge it with kairo team assign/);
  assert.match(analyzed.output, /Draft team created/);
  const json = await run('analyze', { yes: true, json: true, analyst: analyst.modelId });
  assert.equal(JSON.parse(json.output).evidenceGapWarnings.length, 1);
  // The warning is truthful: activation still refuses the unacknowledged gap seat.
  const refused = await run('approve', { yes: true, json: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.result.code, 'approval_blocked');
  assert.match((refused.result.reasons ?? []).join('\n'), /capability_unverified/);
});

test('analyze prints no evidence gap line when formation keeps no gap seat', async t => {
  const { run, analyst } = await gapSetup(t, { mark: false });
  const analyzed = await run('analyze', { yes: true, analyst: analyst.modelId });
  assert.equal(analyzed.exitCode, 0);
  assert.doesNotMatch(analyzed.output, /Evidence gap:/);
  const json = await run('analyze', { yes: true, json: true, analyst: analyst.modelId });
  assert.equal(Object.hasOwn(JSON.parse(json.output), 'evidenceGapWarnings'), false);
});

test('the gap warning skips unmeasured markers and acknowledged seats', async () => {
  const { evidenceGapWarnings } = await import('../src/global/team/team-cli.js');
  const model = { adapterId: 'codex', modelId: 'm' };
  const relative = { role: 'Deliverer', model, evidenceGap: { kind: 'relative', capability: 'terminalExecution' } };
  const acknowledged = { ...relative, role: 'Verifier', assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { ...model, role: 'Verifier' } } };
  const lines = evidenceGapWarnings([relative, { ...relative, role: 'Documenter', evidenceGap: { kind: 'unmeasured', capability: 'instructionFollowing' } },
    acknowledged, { role: 'Reviewer', model }]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Deliverer/);
});
