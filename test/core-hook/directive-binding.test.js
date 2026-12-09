// U2 (T2, S113): a directive is bound to project, session AND attempt. The hook declares the attempt id in --launch-facts and
// the core stamps it back, so a directive (or an envelope) for another execution authorizes nothing. Cached restrictions are
// never renewed by a re-read: their expiry is the core marker's own, or the declared value inside the five hour window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, V1, SOL } from './helpers.js';

const load = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);
const { validateLaunchDirective, decideLaunchDirective, parseLaunchFacts } = await load('team/launch-decision.js');
const { projectKeyForPath } = await load('next/project-key.js');

const facts = (extra = {}) => ({ originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-aaaa', ...extra });

test('the core stamps the declared attempt id, together with project key and session id', async () => {
  const w = await matrixWorld('bind-stamp', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', facts()).json;
  assert.equal(d.schema, V1);
  assert.equal(d.stamps.attemptId, 'attempt-aaaa');
  assert.equal(d.stamps.sessionId, 'sess-1');
  assert.equal(d.stamps.projectKey, w.projectKey);
  assert.equal(validateLaunchDirective(d).valid, true);
});

test('two attempts get two directives with different ids, even for identical facts otherwise', async () => {
  const w = await matrixWorld('bind-distinct', { team: BUILDER_TEAM });
  const a = w.directive('team-builder', facts({ attemptId: 'attempt-aaaa' })).json;
  const b = w.directive('team-builder', facts({ attemptId: 'attempt-bbbb' })).json;
  assert.notEqual(a.id, b.id);
  assert.equal(a.stamps.attemptId, 'attempt-aaaa');
  assert.equal(b.stamps.attemptId, 'attempt-bbbb');
});

test('a facts object without an attempt id still yields a directive whose attempt stamp is null (older callers)', async () => {
  const w = await matrixWorld('bind-null', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', { originalProvider: 'codex', sessionId: 'sess-1' }).json;
  assert.equal(d.stamps.attemptId, null);
  assert.equal(validateLaunchDirective(d).valid, true);
});

test('a malformed attempt id is an invalid request (typed error, exit 1), never a directive', async () => {
  const w = await matrixWorld('bind-bad', { team: BUILDER_TEAM });
  for (const bad of ['', 'x'.repeat(200), 'a\nb', 7, {}]) {
    const ran = w.directive('team-builder', JSON.stringify(facts({ attemptId: bad })));
    assert.equal(ran.status, 1, JSON.stringify(bad));
    assert.equal(ran.json?.code, 'invalid_launch_facts');
  }
  assert.equal(parseLaunchFacts(facts({ attemptId: 5 })).ok, false);
});

test('the validator rejects a tampered attempt stamp', async () => {
  const w = await matrixWorld('bind-validator', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', facts()).json;
  for (const attemptId of [5, '', 'a\u0000b', {}]) assert.equal(validateLaunchDirective({ ...d, stamps: { ...d.stamps, attemptId } }).valid, false, JSON.stringify(attemptId));
});

test('contract_inactive and contract_corrupt envelopes carry the declared attempt and session, so they bind too', async () => {
  const w = await matrixWorld('bind-envelope', { team: BUILDER_TEAM });
  await w.setContract({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: false });
  const inactive = w.directive('team-builder', facts()).json;
  assert.equal(inactive.state, 'contract_inactive');
  assert.equal(inactive.attemptId, 'attempt-aaaa');
  assert.equal(inactive.sessionId, 'sess-1');
  await w.setContract('{not json');
  const corrupt = w.directive('team-builder', facts()).json;
  assert.equal(corrupt.state, 'contract_corrupt');
  assert.equal(corrupt.attemptId, 'attempt-aaaa');
});

// ---- cached restrictions are never renewed by a re-read
const ONE_HOUR = 3600_000;
function decideAt(w, now, cached) {
  return decideLaunchDirective({ offered: V1, rawFacts: JSON.stringify(facts({ agent: 'team-builder', cachedRestrictions: cached })), cwd: w.dirs.project, homeDir: w.dirs.harness, projectRoot: w.dirs.project, now: () => now,
    activeHost: 'claude-code' });
}

test('re-reading a core marker never moves its expiry: the directive repeats the marker\'s own expiresAt', async () => {
  const w = await matrixWorld('bind-marker-ttl', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const t0 = Date.now();
  const first = (await decideAt(w, t0 + 1000)).restrictions?.confirmed ?? [];
  const later = (await decideAt(w, t0 + 20 * 60_000)).restrictions?.confirmed ?? [];
  assert.equal(first.length, 1, 'the marker restricts codex');
  assert.equal(later.length, 1);
  assert.equal(later[0].expiresAt, first[0].expiresAt, 'a later read keeps the original expiry');
});

test('a cached restriction with the same declared expiry keeps that expiry on every re-read (no renewal)', async () => {
  const w = await matrixWorld('bind-cached-ttl', { team: BUILDER_TEAM });
  const { projectKey } = w;
  const t0 = Date.now(), expires = t0 + 2 * ONE_HOUR;
  const cached = [{ origin: 'dir-1', projectKey, sessionId: 'sess-1', provider: 'codex', kind: 'confirmed_exhaustion', confirmedAt: new Date(t0).toISOString(), expiresAt: new Date(expires).toISOString(), state: 'confirmed' }];
  await w.breakLedger(); // source unreadable: the declared restriction is the only evidence of the restriction
  const a = (await decideAt(w, t0 + 1000, cached)).restrictions.confirmed.find(r => r.provider === 'codex');
  const b = (await decideAt(w, t0 + 30 * 60_000, cached)).restrictions.confirmed.find(r => r.provider === 'codex');
  assert.ok(a && b);
  assert.equal(a.expiresAt, new Date(expires).toISOString());
  assert.equal(b.expiresAt, a.expiresAt, 'the expiry of the second read is the declared one, not now plus a window');
});

test('a cached restriction past the five hour horizon, or expired, or from another project or session is ignored', async () => {
  const w = await matrixWorld('bind-cached-bounds', { team: BUILDER_TEAM });
  await w.breakLedger();
  const t0 = Date.now();
  const base = { origin: 'dir-1', projectKey: w.projectKey, sessionId: 'sess-1', provider: 'codex', kind: 'confirmed_exhaustion', confirmedAt: new Date(t0).toISOString(), state: 'confirmed' };
  const at = ms => new Date(t0 + ms).toISOString();
  const cases = {
    beyond: { ...base, expiresAt: at(6 * ONE_HOUR) }, expired: { ...base, expiresAt: at(-1000) },
    otherProject: { ...base, projectKey: projectKeyForPath('/nonexistent/other'), expiresAt: at(ONE_HOUR) }, otherSession: { ...base, sessionId: 'sess-2', expiresAt: at(ONE_HOUR) },
  };
  for (const [name, cached] of Object.entries(cases)) {
    const d = await decideAt(w, t0 + 1000, [cached]);
    assert.equal(d.restrictions.confirmed.some(r => r.provider === 'codex'), false, name);
    assert.ok(d.restrictions.ignored.some(r => r.provider === 'codex'), `${name} is reported as ignored`);
  }
});

// ---- negotiated admission status (the hook's only way to read the file state: it cannot derive the project key)
test('admission status with --launch-protocol reports state, effectiveness and the activation record; the plain status is unchanged', async () => {
  const { runCore, ACTIVE } = await import('./helpers.js');
  const w = await matrixWorld('bind-status', { team: BUILDER_TEAM });
  const status = (...extra) => runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project, ...extra]);
  const plain = status();
  assert.equal('activation' in plain.json, false, 'the plain status never surfaces the record');
  const negotiated = status('--launch-protocol', V1);
  assert.equal(negotiated.status, 0, negotiated.stderr);
  assert.deepEqual({ schema: negotiated.json.schema, state: negotiated.json.state, effective: negotiated.json.effective }, { schema: 'kairo.admission-state/v1', state: 'active', effective: true });
  assert.deepEqual(negotiated.json.activation.consumers, ACTIVE.activation.consumers);
  await w.setContract({ ...ACTIVE, activation: undefined });
  assert.equal(status('--launch-protocol', V1).json.effective, false, 'enabled without a record is configured, not effective');
  await w.setContract({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: false });
  assert.deepEqual(status('--launch-protocol', V1).json.reason, 'disabled');
  await w.setContract('{broken');
  const corrupt = status('--launch-protocol', V1);
  assert.equal(corrupt.json.state, 'invalid');
  assert.equal(corrupt.json.effective, false);
  assert.notEqual(status('--launch-protocol', 'kairo.launch-directive/v9').status, 0, 'an unsupported version is refused');
});
