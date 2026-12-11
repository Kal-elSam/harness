// S121 correction batch: with an effective activation the protocol is mandatory for every consumer that can launch an agent, and the
// veto removal V1-V6 follows the same effective activation (an enabled file alone keeps the legacy vetoes). Every test goes through a real
// entry point WITHOUT passing launchProtocol: team exec and the service are run as the product runs them, the hook runs unmodified with its
// switch left undefined, and the timeout is a real child that outlives the hook deadline. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { matrixWorld, V1, SOL, SONNET, HAIKU, LUNA, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, ran, negotiated, assertDenied } from './live/support.js';
import { harness } from '../helpers/setup-harness.js';
import { loadProjectRoleCatalog } from '../../src/global/intelligence/role-catalog.js';
import { admissionContractPath } from '../../src/global/team/admission-contract.js';
import { readTeamRoute } from '../../src/global/team/routing-input-cache.js';

guardActiveCheckouts();

const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { handedExec } = await import('./handover.js');
const { createConversationService } = await import(new URL('../../src/global/team/service.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const ACTIVATION = { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
/** team exec exactly as the CLI calls it: no launchProtocol anywhere. The child is a stub that records spawns. */
function exec(w, extra) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, stdin: [Buffer.from('Kairo-Execution-Id: 11111111-2222-4333-8444-555555555555\nwork')],
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }); return child; } };
  return handedExec({ noRecord: true, cwd: w.dirs.project, ...extra }, deps).then(code => ({ code, spawns, err }));
}
const claudeSpawns = r => r.spawns.filter(s => /claude/.test(s.command));

test('1. team exec without launchProtocol and an effective contract with Claude exhausted: zero launches to the exhausted provider', async () => {
  const w = await effective('s121-1');
  await w.writer('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  const r = await exec(w, { provider: 'claude', model: 'sonnet', role: 'Reviewer', taskId: 'task-1' });
  assert.equal(claudeSpawns(r).length, 0, 'nothing reached the exhausted provider');
  assert.equal(r.spawns.length, 0);
  assert.notEqual(r.code, 0);
  assert.match(r.err.join(''), /Launch denied \(/);
});

test('2. team exec with an unqualified Haiku: the directive applies P6 and nothing launches', async () => {
  const w = await effective('s121-2');
  await w.writer('codex', 'sol');
  const r = await exec(w, { provider: 'claude', model: 'haiku', role: 'Reviewer', taskId: 'task-1' });
  assert.equal(r.spawns.length, 0);
  assert.match(r.err.join(''), /MODEL_UNREPRESENTABLE, P6/);
});

test('3. the service with an unreadable ledger never runs a linked Reviewer through a silent legacy degradation', async () => {
  const w = await effective('s121-3');
  await w.writer('codex', 'sol');
  await w.breakLedger();
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: ['codex', 'claude'] });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL, LUNA, HAIKU, SONNET], eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: {}, modelEntitlement: {}, models: [SOL, LUNA, HAIKU, SONNET] } });
  let route, failure;
  try { route = await service.routeProjectExecution('Reviewer', w.dirs.project, { taskId: 'task-1' }); } catch (error) { failure = error; }
  const selected = route?.provider ?? null;
  assert.equal(selected, null, `no provider is selected: ${JSON.stringify(route && { decision: route.decision, provider: route.provider })}${failure ? ` (threw ${failure.message})` : ''}`);
  assert.ok(failure || route.launchDirective || route.decision.startsWith('WAIT_FOR_'), 'the answer is a wait, a directive or a refusal, never a legacy route');
});

// ---- V1 to V6 ---------------------------------------------------------------------------------------------------------
const models = ['codex', 'claude'].flatMap(adapterId => [1, 4, 10].map((price, index) => ({ adapterId, modelId: `${adapterId}-${index}`, displayName: `${adapterId}-${index}`, accessMode: 'automatic',
  intelligenceIndex: [40, 50, 60][index], codingIndex: 90 + index, gpqa: .80 + index * .03, hle: .70 + index * .03, priceInputPerMTok: price, priceOutputPerMTok: price })));
for (let index = 0; index < 4; index++) models.push({ ...models[0], modelId: `low-reference-${index}`, intelligenceIndex: 10 + index, codingIndex: 10 + index });
const BOTH = ['codex', 'claude'];
const REVIEW_ON_BUILDER = [{ role: 'Builder', model: models[0], assignmentSource: 'recommended' }, { role: 'Reviewer', model: models[2], assignmentSource: 'recommended' }];
async function approval(t, contract) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kairo-s121-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const strategy = { status: 'suggested', orchestrator: { source: 'host' }, projectTeam: REVIEW_ON_BUILDER, roleCapabilities: Object.fromEntries(REVIEW_ON_BUILDER.map(r => [r.role, { required: ['reasoning'] }])) };
  const h = await harness({ strategy, serviceDeps: { teamProviders: BOTH, env: {}, loadProjectRoleCatalog: () => loadProjectRoleCatalog({ projectRoot: dir }) } });
  t.after(() => Promise.all([rm(h.root, { recursive: true, force: true }), rm(h.home, { recursive: true, force: true })]));
  Object.assign(h.modelIntelligence, { scoredAll: models, manualSelectionScoredPool: models, eligibility: { codex: { ok: true }, claude: { ok: true } } });
  const path = admissionContractPath(h.home, h.root);
  if (contract) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(contract)); }
  return h.service.approveProjectStrategy({ cwd: h.root });
}
/** V5 (split Builder team) and V6 (Reviewer on a Builder provider) through the real route entry, on one project. */
async function routeWith(label, contract) {
  const w = await matrixWorld(label, { team: [['Builder', SOL], ['Data Builder', SONNET], ['Reviewer', SOL]], pools: { Builder: [SOL], 'Data Builder': [SONNET], Reviewer: [SOL] } });
  await mkdir(join(w.dirs.project, '.kairo'), { recursive: true });
  await writeFile(join(w.dirs.project, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Data Builder', description: 'Builds data pipelines', extends: 'Builder' }] }));
  if (contract) await w.setContract(contract);
  const read = role => readTeamRoute({ role, cwd: w.dirs.project, homeDir: w.dirs.harness, admissionContract: 1 }, {});
  return { split: await read('Builder'), reviewer: await read('Reviewer') };
}
const vetoed = ({ split, reviewer }) => ({ v5: split.decision === 'WAIT_FOR_PROJECT_TEAM' && /All Builders must use one provider/.test(split.why),
  v6: (reviewer.rejections ?? []).some(r => r.provider === 'codex' && r.reason === 'unqualified') });

test('4. enabled: true without an activation record: V1 to V6 keep their legacy behavior', async t => {
  const approved = await approval(t, ENABLED);
  assert.equal(approved.ok, false, 'V3 and V4: the same-provider Reviewer is still refused');
  assert.match(approved.reasons.join(' '), /needs a different provider than every Builder/);
  assert.deepEqual(vetoed(await routeWith('s121-4', ENABLED)), { v5: true, v6: true }, 'V5 and V6 still veto');
  const { resolveVetoRemoval } = await import('../../src/global/team/admission-contract.js');
  const w = await matrixWorld('s121-4r');
  await w.setContract(ENABLED);
  assert.equal(await resolveVetoRemoval(w.dirs.harness, w.dirs.project, { declared: true }), false, 'V1 and V2 read the same reader');
});

test('5. effective activation: V1 to V6 are lifted together and the per-task admission stays mandatory', async t => {
  const approved = await approval(t, { ...ENABLED, activation: ACTIVATION });
  assert.equal(approved.ok, true, JSON.stringify(approved.reasons));
  assert.deepEqual(vetoed(await routeWith('s121-5', { ...ENABLED, activation: ACTIVATION })), { v5: false, v6: false }, 'V5 and V6 are lifted');
  const { resolveVetoRemoval } = await import('../../src/global/team/admission-contract.js');
  const w = await matrixWorld('s121-5r');
  assert.equal(await resolveVetoRemoval(w.dirs.harness, w.dirs.project, { declared: true }), true);
  // Task admission stays mandatory: a linked Reviewer on a provider that wrote the task is still denied by the directive.
  const x = await effective('s121-5x');
  await x.writer('codex', 'sol'); await x.writer('claude', 'sonnet');
  const out = drive(x, { events: [agentEvent('kairo-reviewer', { prompt: reviewPrompt() })] });
  assertDenied(out, 0, 'WAIT_FOR_INDEPENDENT_REVIEW', 'P10');
});

test('6. a core reply that outlives the 2000 ms hook deadline applies the matching X policy and a late reply is never applied', async () => {
  const w = await effective('s121-6');
  await w.writer('codex', 'sol');
  const slow = await mkdtemp(join(tmpdir(), 'kairo-s121-slow-'));
  t6cleanup.push(slow);
  const bin = join(slow, 'slow-kairo.mjs');
  // A core whose negotiated route answers a perfectly valid directive, but only after 2600 ms.
  await writeFile(bin, `import { spawnSync } from 'node:child_process';\nconst argv = process.argv.slice(2);\nconst real = ${JSON.stringify(join(w.dirs.root, '..'))};\n`
    + `if (argv[1] === 'route' && argv.includes('--launch-protocol')) await new Promise(r => setTimeout(r, 2600));\n`
    + `const ran = spawnSync(process.execPath, [${JSON.stringify(new URL('../../bin/kairo.js', import.meta.url).pathname)}, ...argv], { stdio: 'inherit', env: process.env });\nprocess.exit(ran.status ?? 1);\n`);
  const started = Date.now();
  const out = drive(w, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })], kairoBin: bin });
  assert.ok(Date.now() - started >= 2000, 'the scenario really waited for the deadline');
  assertDenied(out, 0, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.ok(out.timings.some(t => t.sub === 'route' && t.timedOut), 'the transport reported a real timeout for the negotiated route');
  assert.equal(out.launches.length, 0, 'the late directive was never applied');
  assert.equal(ran(out, 'record-launch').length, 0);
});
const t6cleanup = [];
test.after(async () => { for (const path of t6cleanup) await rm(path, { recursive: true, force: true }); });

test('the hook negotiates without being told to, effective or not (S122: contract_inactive is the core answer that ends in legacy)', async () => {
  const w = await effective('s121-hook');
  await w.writer('codex', 'sol');
  const on = drive(w, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })], options: {} });
  assert.ok(negotiated(on).length >= 1, 'the hook negotiated without being told to');
  const off = await matrixWorld('s121-hook-off');
  await off.setContract(ENABLED);
  const legacy = drive(off, { events: [agentEvent('team-builder')], options: {} });
  assert.equal(negotiated(legacy).length, 1, 'one negotiated read; the core answered configured_not_effective');
});
