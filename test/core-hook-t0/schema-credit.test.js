// T0 item 5 and the P12g/S111 credit check. Can the current schemas carry the protocol version, the stamps (projectKey,
// sessionId, issuedAt, expiresAt) and an activation record, and can anything read them as credit? The directive used here
// is a FIXTURE (fixture-launch-directive-v1.json): the core does not produce directives, and nothing below is proof of
// real enforcement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { world, runCore, CONTRACT, WORKTREE } from './harness.js';
import { guardActiveCheckouts } from './guard.js';

guardActiveCheckouts();

const fixture = JSON.parse(readFileSync(new URL('./fixture-launch-directive-v1.json', import.meta.url), 'utf8'));
const { _fixture, schema: _s, decision: _d, reasonCode: _r, ...carried } = fixture; // protocolVersion, stamps, activation
const E1 = '11111111-1111-4111-8111-111111111111';
const readRows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

test('fixture is labeled and the core produces no directive (not accepted as enforcement proof)', () => {
  assert.match(fixture._fixture, /^FIXTURE ONLY/);
  const out = readFileSync(join(WORKTREE, 'src', 'global', 'team', 'project-router.js'), 'utf8');
  assert.equal(/decideLaunch|launch-directive/.test(out), false);
});

test('admission contract file: extra protocol fields persist beside the v1 record, the reader ignores them and returns the same state', async () => {
  const w = await world('schema-contract');
  const plain = { ...CONTRACT };
  await w.setContract(plain);
  const before = runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project]).json;
  await w.setContract({ ...plain, ...carried });
  const withExtras = runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project]).json;
  assert.deepEqual(withExtras, before, 'no schema change was needed to store them, and the core surfaces none of them');
  assert.equal(withExtras.state, 'active');
  for (const key of ['protocolVersion', 'stamps', 'activation']) assert.equal(key in withExtras, false, `${key} is not readable through the core`);
  // The version fields that exist are strict: they cannot carry the protocol version without invalidating the file.
  for (const [name, changed] of [['contract', { ...plain, contract: 2 }], ['schema', { ...plain, schema: 'kairo.admission-contract/v2' }], ['enabled', { ...plain, enabled: 'yes' }]]) {
    await w.setContract(changed);
    const read = runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project]);
    assert.equal(read.json.state, 'invalid', name);
    assert.equal(read.status, 1, name);
  }
  // An extra activation record cannot activate anything by itself: a disabled file with an active activation stays inactive.
  await w.setContract({ ...plain, enabled: false, ...carried });
  assert.equal(runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project]).json.state, 'inactive');
});

test('routing trace: the builder keeps explicit fields only, so protocolVersion, stamps and activation are dropped (schema change needed)', async () => {
  const w = await world('schema-trace');
  const payload = { source: 'hook', role: 'Reviewer', agent: 'team-reviewer-codex', taskId: w.taskId, executionId: E1, routingDecision: { kind: 'valid', code: 'ROUTED' },
    effectiveLaunch: { provider: 'claude', evidence: 'requested' }, ...carried, projectKey: carried.stamps.projectKey, sessionId: 'fixture-session-0001', protocolVersion: 1 };
  const ran = runCore(w.dirs, ['team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', w.dirs.project]);
  assert.equal(ran.status, 0, ran.stderr);
  const [row] = await readRows(join(w.sessions, 'routing-trace.jsonl'));
  assert.equal(row.schema, 'kairo.routing-trace/v2');
  for (const key of ['protocolVersion', 'stamps', 'activation', 'projectKey', 'sessionId', 'issuedAt', 'expiresAt']) assert.equal(key in row, false, `${key} must not persist in a trace row`);
});

test('launch ledger: rows are built from explicit fields, so the same protocol fields are dropped', async () => {
  const w = await world('schema-ledger');
  const { appendLaunchRecord } = await import('../../src/global/team/launch-ledger.js');
  const row = await appendLaunchRecord(w.dirs.harness, w.dirs.project, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'gpt-a', taskId: w.taskId, executionId: E1, ...carried, sessionId: 'x', projectKey: 'y' });
  for (const key of ['protocolVersion', 'stamps', 'activation', 'sessionId', 'projectKey']) assert.equal(key in row, false, key);
  assert.deepEqual(Object.keys(row).filter(key => ['executionId', 'taskId', 'taskIdStatus'].includes(key)).sort(), ['executionId', 'taskId', 'taskIdStatus']);
});

test('credit: stamps, protocol fields, activation and a governed linked Reviewer trace row alone never produce REVIEWED_PENDING_PROVENANCE', async () => {
  const w = await world('credit');
  await w.setContract({ ...CONTRACT, ...carried });
  await w.recordWriter('codex', 'gpt-a', 1);
  // A linked, valid, governed Reviewer launch on claude, with every protocol field a future directive would carry.
  const trace = { source: 'hook', role: 'Reviewer', agent: 'team-reviewer-codex', taskId: w.taskId, executionId: E1, admissionContract: 1, selectedProvider: 'claude',
    routingDecision: { kind: 'valid', code: 'ROUTED' }, effectiveLaunch: { agent: 'team-reviewer-codex', provider: 'claude', evidence: 'requested' }, ...carried };
  assert.equal(runCore(w.dirs, ['team', 'record-trace', '--payload', JSON.stringify(trace), '--cwd', w.dirs.project]).status, 0);
  const launch = runCore(w.dirs, ['team', 'record-launch', '--agent', 'team-reviewer-codex', '--adapter', 'claude', '--model', 'son-a', '--track-identity', `--task-id=${w.taskId}`, '--execution-id', E1, '--cwd', w.dirs.project]);
  assert.equal(launch.status, 0, launch.stderr);
  const [traceRow] = await readRows(join(w.sessions, 'routing-trace.jsonl'));
  assert.equal(traceRow.governance, 'governed', 'the row really is in the governed state the S111 check is about');
  assert.equal(traceRow.taskIdStatus, 'linked');
  const state = runCore(w.dirs, ['team', 'task-state', '--task-id', w.taskId, '--cwd', w.dirs.project, '--json']).json;
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.ok(state.reasons.includes('review_not_completed'), JSON.stringify(state.reasons));
  assert.ok(state.reasons.includes('no_bound_verdict'), JSON.stringify(state.reasons));
  // And the route: the hook-shaped route for this task is still not credited by the linked Reviewer row.
  const route = w.roleRoute('Reviewer', { task: true });
  assert.deepEqual(route.json.excludedProviders, ['codex']);
});

// ---- S111 / P12g consumer check, static part ----
const walk = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (name === 'node_modules' || name === '.git') return [];
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const productFiles = [...walk(join(WORKTREE, 'src')), ...walk(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks')), ...walk(join(WORKTREE, 'bin'))]
  .filter(path => /\.(js|ts|mjs)$/.test(path) && !/\.test\./.test(path));

test('P12g: ROUTED_LINKED and governed-provisional exist only in the decision module and the hook validator mirror (a vocabulary, not a consumer); no code beyond the trace builder touches the trace governance field', () => {
  const find = pattern => productFiles.filter(path => pattern.test(readFileSync(path, 'utf8'))).map(path => relative(WORKTREE, path));
  // T1 introduced the vocabulary in the decision module; T2 mirrors the closed matrix in the hook's schema check (data to validate
  // against, never read to grant anything: the parity test pins the copy). register.ts, the consumer, must not mention it.
  // T3 adds the trace builder: it maps a matrix row to a row class (evidence, operational, legacy) so consumers can WITHHOLD credit
  // from rows whose cell is not provisional. The name is a table key there, never a grant (tested in t3-core.test.js).
  const VOCABULARY = ['src/global/team/launch-decision.js', 'integrations/claude-code/kairo-router/hooks/launch-protocol.ts'];
  assert.deepEqual(find(/ROUTED_LINKED/), VOCABULARY);
  assert.deepEqual(find(/governed-provisional|governed_provisional/), ['src/global/team/launch-decision.js', 'src/global/team/routing-trace.js', 'integrations/claude-code/kairo-router/hooks/launch-protocol.ts']);
  // The only place the trace field `governance` is produced; nothing else reads a row's `.governance`.
  assert.deepEqual(find(/\bgovernance\s*=\s*claim/), ['src/global/team/routing-trace.js']);
  const readers = find(/\b(row|trace|entry|r)\??\.governance\b|\[['"]governance['"]\]|governance\s*===?\s*['"](governed|observable|override|degraded|denied)['"]/);
  assert.deepEqual(readers, [], `trace governance read as data in: ${readers.join(', ')}`);
});

test('P12g: the consumers of trace and ledger rows grant nothing from governance or a linked row alone (task-authorship only denies; task-governance needs outcome, bound verdict and an active stamp)', () => {
  const authorship = readFileSync(join(WORKTREE, 'src', 'global', 'team', 'task-authorship.js'), 'utf8');
  const governance = readFileSync(join(WORKTREE, 'src', 'global', 'team', 'task-governance.js'), 'utf8');
  assert.match(authorship, /It can only deny/);
  assert.match(governance, /A declaration or a stamp is never evidence of provider or authorship; it can only withhold credit\./);
  // The credit return is reachable only after every reason check; the single success state is REVIEWED_PENDING_PROVENANCE.
  const successReturns = governance.match(/return finish\('REVIEWED_PENDING_PROVENANCE'/g) ?? [];
  assert.equal(successReturns.length, 1);
  for (const required of ['review_not_completed', 'no_bound_verdict', 'verdict_admission_failed', 'review_launch_not_enforced', 'review_provider_excluded']) assert.match(governance, new RegExp(required));
});
