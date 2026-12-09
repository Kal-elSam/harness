// Trusted quota before adaptive routing (odd/tasks/runtime-stage-02.md S2), through the public readTeamRoute: the routing snapshot
// (the cached capacity) can say quota unknown while trusted observations exist. The route integrates those observations, keeps a
// newer snapshot, keeps every untrusted row out of the availability decision, and never touches the launch authority.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendObservedWindows, readUsageSamples, usageSamplesPath } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, authorityKeyPath, issueGrant } from '../src/global/team/launch-authority.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTaskAdmissionInputs, readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

const MIN = 60000;
const HOUR = 3600000;
const ROLE = 'Documenter';
const approvedAt = '2026-11-30T10:00:00Z';
// The row carries the benchmark values the real scorer needs to qualify it for the role (03B: an approved seat is not a qualified model); the other values keep their data.
const model = (adapterId, modelId) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  utility: 1, ...EVIDENCE.qualified, intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: 3, priceOutputPerMTok: 3 });
const seat = model('codex', 'x1');
const windows = (fiveHour, weekly, at) => ({ quotaRemainingPercent: Math.min(fiveHour, weekly), quotaWindows: [
  { kind: '5h', remainingPercent: fiveHour, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: weekly, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-trusted-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: [{ role: ROLE, model: seat, assignmentSource: 'recommended' }] });
  const writeCache = async (providerCapacity, generatedAt = Date.now()) => {
    const path = routingInputCachePath(home, root);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt, approvedAt, models: [seat],
      roles: { [ROLE]: { pool: [seat] } }, eligibility: { codex: { ok: true } }, modelEntitlement: {}, providerCapacity }));
  };
  const observe = (fiveHour, weekly, { at = Date.now(), exhausted } = {}) => appendObservedWindows(home, 'codex', [
    { window: '5h', remainingPercent: fiveHour, resetsAt: at + 2 * HOUR, exhausted },
    { window: 'weekly', remainingPercent: weekly, resetsAt: at + 100 * HOUR, exhausted }], { now: () => at, source: 'codex-app-server' });
  const route = (deps = {}) => readTeamRoute({ role: ROLE, cwd: root, homeDir: home }, { teamProviders: ['codex'], now: () => Date.now(), ...deps });
  return { root, home, writeCache, observe, route };
}

test('RED: the snapshot says quota unknown while a trusted observation says exhausted; the route does not launch the exhausted provider', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(40, 40, { exhausted: true });
  const route = await f.route();
  assert.notEqual(route.decision, 'ROUTED', route.why);
  assert.equal(route.provider, null);
  assert.equal(route.admission.decision, 'wait');
  assert.match(route.admission.reason, /provider exhausted \(trusted observation/);
  assert.ok(Number.isFinite(route.admission.waitUntil));
});

test('the snapshot says quota unknown while trusted observations exist: the admission reads the observed windows', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(90, 80);
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.model.modelId, 'x1');
  // Stage 02 Unit 2: no task-cost history, so the observed windows admit by availability (no constant percentage is charged).
  assert.match(route.admission.reason, /Admitted by availability: no task-cost history \(unknown amount\); 5h 90% and weekly 80% are available/);
});

test('previous behavior: a snapshot newer than the observations stands, and untrusted rows never decide availability', async t => {
  const f = await fixture(t);
  const at = Date.now();
  await f.observe(5, 5, { at: at - 2 * MIN });
  await f.writeCache({ codex: windows(90, 80, at) }, at);
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.match(route.admission.reason, /Admitted by availability: no task-cost history \(unknown amount\); 5h 90%/, 'the newer snapshot decides, not the older observation');

  // Legacy rows (no source) keep feeding history but prove nothing: a snapshot that says unknown stays unknown.
  const g = await fixture(t);
  await g.writeCache({ codex: {} });
  const path = usageSamplesPath(g.home, 'codex');
  await mkdir(dirname(path), { recursive: true });
  const legacy = (window, reset) => JSON.stringify({ provider: 'codex', window, remainingPercent: 1, resetsAt: Date.now() + reset, timestamp: Date.now() - MIN });
  await writeFile(path, `${legacy('5h', 2 * HOUR)}\n${legacy('weekly', 100 * HOUR)}\n`);
  const kept = await g.route();
  assert.equal(kept.decision, 'ROUTED');
  assert.match(kept.admission.reason, /Quota unknown; retaining qualified candidate/);
});

// The routed effort reads the trusted effective capacity, not the raw cached quota: a raw value the trusted observation supersedes
// never lowers (or keeps) the effort on its own.
test('RED: effort follows the trusted effective capacity, not a raw cached quota the observation supersedes', async t => {
  const baseline = await fixture(t);
  await baseline.writeCache({ codex: windows(90, 80, Date.now()) });
  const healthy = await baseline.route();
  assert.equal(healthy.decision, 'ROUTED', healthy.why);

  // Raw cache says 10% left (no windows); the newer trusted observation says healthy: the effort stays the healthy one.
  const raw = await fixture(t);
  await raw.writeCache({ codex: { quotaRemainingPercent: 10 } }, Date.now() - 2 * MIN);
  await raw.observe(90, 80);
  const routed = await raw.route();
  assert.equal(routed.decision, 'ROUTED', routed.why);
  assert.equal(routed.effort, healthy.effort);
  assert.doesNotMatch(routed.effortReason, /quota 10% left/);

  // The reverse: raw cache says 90% (no windows); the newer trusted observation says 10%: the effort is lowered from the trusted value.
  const tight = await fixture(t);
  await tight.writeCache({ codex: { quotaRemainingPercent: 90 } }, Date.now() - 2 * MIN);
  await tight.observe(10, 10);
  const lowered = await tight.route();
  assert.equal(lowered.decision, 'ROUTED', lowered.why);
  assert.match(lowered.effortReason, /codex quota 10% left lowers it/);
});

test('previous behavior: with no trusted observation the effort reads the cached quota as before', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: windows(20, 20, Date.now()) });
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.match(route.effortReason, /codex quota 20% left lowers it/);
});

test('previous behavior of readTaskAdmissionInputs: the samples are the stored rows and an untrusted store leaves the capacity unchanged', async t => {
  const f = await fixture(t);
  const now = Date.now();
  const rows = [{ provider: 'codex', window: '5h', remainingPercent: 30, resetsAt: now + HOUR, timestamp: now - MIN }];
  const capacity = { codex: windows(60, 60, now) };
  const inputs = await readTaskAdmissionInputs(f.home, [], [], ['codex', 'codex'], now, { readUsageSamples: async () => rows, providerCapacity: capacity });
  assert.deepEqual(inputs.samples, rows);
  assert.deepEqual(inputs.providerCapacity, capacity);
  assert.deepEqual(inputs.capacity, capacity);
  assert.deepEqual(inputs.admissionLedger, []);
  const plain = await readTaskAdmissionInputs(f.home, [], [], ['codex'], now, { readUsageSamples: async () => rows });
  assert.equal('providerCapacity' in plain, false);
  assert.deepEqual(await readUsageSamples(f.home, 'codex', { now: () => now }), [], 'nothing was written to the store');
});

test('a route query writes nothing to the launch authority: no ledger, no key, and an existing ledger keeps its bytes', async t => {
  const f = await fixture(t);
  await f.writeCache({ codex: {} });
  await f.observe(90, 80);
  await f.route();
  assert.equal(existsSync(accountLedgerPath(f.home)), false);
  assert.equal(existsSync(dirname(accountLedgerPath(f.home))), false);
  assert.equal(existsSync(authorityKeyPath(f.home)), false);

  await issueGrant({ homeDir: f.home, now: Date.now(), binding: { role: ROLE, agent: 'kairo-documenter', provider: 'codex', model: 'x1', effort: 'medium',
    taskId: 'task-1', scope: 'task', permissions: ['read-only'], workspace: f.root, strategyFingerprint: 'fp' } });
  const ledger = await readFile(accountLedgerPath(f.home), 'utf8');
  const key = await readFile(authorityKeyPath(f.home));
  const route = await f.route();
  assert.equal(route.decision, 'ROUTED');
  assert.equal(await readFile(accountLedgerPath(f.home), 'utf8'), ledger);
  assert.deepEqual(await readFile(authorityKeyPath(f.home)), key);
  assert.equal(existsSync(`${accountLedgerPath(f.home)}.lock`), false);
});
