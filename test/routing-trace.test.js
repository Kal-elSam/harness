import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

test('record-trace persists the decision without private inputs', () => {
  const home = mkdtempSync(join(tmpdir(), 'routing-trace-test-'));
  const payload = { source: 'hook', prompt: 'PRIVATE PROMPT', apiKey: 'sk-secret123456', routingDecision: { kind: 'valid' }, selectedProvider: 'codex', selectedModel: 'gpt-a', effectiveLaunch: { provider: 'claude', model: 'sonnet', agent: 'builder', evidence: 'confirmed' } };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, '');
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const file = walk(home).find(path => path.endsWith('/routing-trace.jsonl'));
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /PRIVATE PROMPT|sk-secret123456/);
  const row = JSON.parse(text);
  assert.equal(row.fallbackDetected, true);
  assert.equal(row.schema, 'kairo.routing-trace/v2');
  assert.equal(row.effectiveLaunch.evidence, 'confirmed');
  assert.equal(row.role, 'unknown');
  assert.equal(row.observedConsumption, 'unknown');
});

test('A same-family Claude alias is unproven at launch: neither a match nor a fallback', () => {
  const home = mkdtempSync(join(tmpdir(), 'routing-trace-alias-'));
  const payload = { selectedProvider: 'claude', selectedModel: 'claude-sonnet-5-5', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'claude', model: 'sonnet', evidence: 'requested' } };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0); assert.equal(result.stdout, '');
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const row = JSON.parse(readFileSync(walk(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8'));
  assert.equal(row.fallbackDetected, null); assert.equal(row.fallbackReason, null);
  assert.deepEqual([row.requestedModelId, row.dispatchedModelAlias, row.observedModelId, row.identityStatus], ['claude-sonnet-5-5', 'sonnet', null, 'unverified']);
});

test('decision kinds, redaction, and quota use the public trace command', () => {
  const scenarios = [
    [{ kind: 'valid' }, 'codex', 'gpt', 'codex', 'gpt', false, null],
    [{ kind: 'valid' }, 'codex', 'gpt', 'claude', 'sonnet', true, 'Provider differs'],
    [{ kind: 'invalid', reason: 'blocked' }, null, null, 'claude', null, true, 'blocked'],
    [{ kind: 'absent', reason: 'no route' }, null, null, 'claude', null, true, 'no route'],
    [{ kind: 'denied' }, null, null, 'claude', 'sonnet', false, null],
  ];
  for (const [decision, selectedProvider, selectedModel, provider, model, expected, reason] of scenarios) {
    const home = mkdtempSync(join(tmpdir(), 'trace-case-'));
    const payload = { prompt: 'PRIVATE PROMPT', selectedProvider, selectedModel, routingDecision: decision, effectiveLaunch: { provider, model, evidence: 'unknown' }, rejectionReasons: [{ provider: 'codex', model: { modelId: 'gpt' }, reason: 'key sk-abcdefghijk', detail: 'detail' }], candidates: [{ provider: 'codex', model: { modelId: 'gpt' } }], selectionReason: 'Bearer secret-token', quotaSnapshot: { generatedAt: '2026-01-01', stale: true, ignored: 'secret-field', providers: { codex: { tier: 'CONSERVE', ignored: 'secret-field', windows: [{ name: 'week', remainingPercent: 33, resetsAt: 'tomorrow', ignored: 'secret-field' }] } } } };
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, '');
    const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
    const files = walk(home), serialized = readFileSync(files.find(p => p.endsWith('/routing-trace.jsonl')), 'utf8');
    assert.doesNotMatch(serialized, /PRIVATE PROMPT|sk-abcdefghijk|secret-token|secret-field/);
    assert.ok(!files.some(p => /launch-ledger\.jsonl$|project-strategy\.json$/.test(p)));
    const row = JSON.parse(serialized); assert.equal(row.routingDecision.kind, decision.kind); assert.equal(row.fallbackDetected, expected);
    if (reason && decision.kind !== 'valid') assert.match(row.fallbackReason, new RegExp(reason));
    if (decision.kind === 'denied') assert.deepEqual(row.effectiveLaunch, { agent: null, provider: null, model: null, evidence: 'unknown' });
    assert.equal(row.observedConsumption, 'unknown'); assert.equal(row.estimatedConsumption, 'unknown');
    assert.equal(row.rejectionReasons[0].model, 'gpt'); assert.match(row.rejectionReasons[0].reason, /detail/); assert.equal(row.candidates[0].model, 'gpt');
    assert.deepEqual(row.quotaSnapshot, { observedAt: '2026-01-01', stale: true, providers: { codex: { tier: 'CONSERVE', windows: [{ name: 'week', remainingPercent: 33, resetsAt: 'tomorrow' }] } }, attribution: 'none' });
  }
});

test('malformed input fails without a trace', () => {
  const home = mkdtempSync(join(tmpdir(), 'trace-bad-'));
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', '{', '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.equal(result.stdout, ''); assert.deepEqual(readdirSync(home), []);
});

test('team exec records caller selection and survives trace failure', async () => {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Readable } = await import('node:stream');
  for (const fail of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), 'trace-exec-')); const output = [], errors = [], rows = [];
    const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', role: 'Builder' }, {
      homeDir: home, resolveRoot: async () => home, stdin: Readable.from(['task']), stdout: { write: x => output.push(String(x)) }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ readCatalogs: async () => [],
      // Governed first run, step 1: a legacy role launch needs a ROUTED seat; the launched provider and model are the role's routed seat here.
      readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'gpt-test' } }),
      appendRoutingTrace: async (...args) => { if (fail) throw new Error('trace unavailable'); const { appendRoutingTrace } = await import('../src/global/team/routing-trace.js'); rows.push(await appendRoutingTrace(...args)); },
      spawn: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(); child.emit('close', 0, null); }); return child; },
    });
    assert.equal(code, 0); assert.equal(output.join(''), 'answer\n');
    if (fail) assert.match(errors.join(''), /trace unavailable/); else { assert.equal(errors.join(''), ''); assert.equal(rows[0].routingDecision.kind, 'caller_selected'); assert.equal(rows[0].fallbackDetected, false); assert.deepEqual([rows[0].source, rows[0].requestedModelId, rows[0].observedModelId, rows[0].identityStatus], ['exec', 'gpt-test', null, 'unverified']); }
  }
});


test('record-trace preserves legacy launch ledger bytes and readable rows', async () => {
  const { launchLedgerPath, readLaunchLedger, readOutcomeRecords, readRunningLaunches, readModelDistribution } = await import('../src/global/team/launch-ledger.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-legacy-'));
  const root = process.cwd(), path = launchLedgerPath(home, root);
  const row = { at: '2020-01-01T00:00:00.000Z', role: 'Builder', agent: 'team-builder', adapterId: 'codex', modelId: 'legacy', source: 'launch' };
  const original = Buffer.from(JSON.stringify(row) + '\n');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, original);
  const now = Date.parse(row.at) + 1000;
  const snapshot = async () => ({
    launches: await readLaunchLedger(home, root, 'Builder'),
    outcomes: await readOutcomeRecords(home, root),
    running: await readRunningLaunches(home, root, { now: () => now }),
    distribution: await readModelDistribution(home, root, { now: () => now }),
  });
  const baseline = await snapshot();
  assert.deepEqual(baseline.distribution.last7Days, [{ modelId: 'legacy', adapterId: 'codex', launches: 1 }]);
  const payload = { source: 'outcome', agent: 'team-verifier', executionId: 'execution-123', parentExecutionId: 'execution-456', outcome: 'stopped', governance: 'FORGED', routingDecision: { kind: 'valid' }, selectedProvider: 'codex', selectedModel: 'gpt', effectiveLaunch: { provider: 'codex', model: 'gpt' } };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', root], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(await snapshot(), baseline);
  assert.deepEqual(await readLaunchLedger(home, root, 'Builder'), [{ adapterId: 'codex', modelId: 'legacy', role: 'Builder', status: 'completed', at: Date.parse(row.at) }]);
});

test('team exec traces the switched capacity fallback against the previous model', async () => {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const { appendRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Readable } = await import('node:stream');
  const home = mkdtempSync(join(tmpdir(), 'trace-switch-')), rows = [];
  let launches = 0;
  const code = await runTeamExecCli({ provider: 'codex', model: 'first', role: 'Builder' }, {
    homeDir: home, resolveRoot: async () => home, stdin: Readable.from(['task']), stdout: { write() {} }, stderr: { write() {} },
    isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ appendLaunchRecord: async () => {}, appendOutcomeRecord: async () => {},
    nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-sonnet-1-6' } }),
    // Governed first run, step 1: a legacy role launch needs a ROUTED seat; the first launch is the role's routed seat here.
    readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'first' } }),
    appendRoutingTrace: async (...args) => rows.push(await appendRoutingTrace(...args)),
    spawn: () => {
      const child = new EventEmitter(), first = launches++ === 0;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(first ? '' : 'answer\n'); child.stderr.end(first ? 'ERROR: Selected model is at capacity. Please try a different model.\n' : ''); child.emit('close', first ? 17 : 0, null); });
      return child;
    },
  });
  assert.equal(code, 0);
  assert.equal(launches, 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.attempts), [1, 2]);
  assert.deepEqual(rows.map(row => row.outcome), ['failed', 'completed']);
  assert.equal(rows[1].fallbackDetected, true);
  assert.equal(rows[1].selectedProvider, 'codex');
  assert.equal(rows[1].selectedModel, 'first');
  assert.equal(rows[1].effectiveLaunch.provider, 'claude');
  assert.equal(rows[1].effectiveLaunch.model, 'claude-sonnet-1-6');
});

test('trace drops null entries and distinguishes Claude full model versions', () => {
  const home = mkdtempSync(join(tmpdir(), 'trace-null-'));
  const payload = { routingDecision: { kind: 'valid' }, selectedProvider: 'claude', selectedModel: 'claude-sonnet-4', effectiveLaunch: { provider: 'claude', model: 'claude-sonnet-5-5' }, candidates: [null, { provider: 'claude', model: 'sonnet' }], rejectionReasons: [null, { reason: 'quota' }], quotaSnapshot: { providers: { claude: { windows: [null, { name: 'week' }] } } } };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const row = JSON.parse(readFileSync(walk(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8'));
  assert.equal(row.fallbackDetected, true);
  assert.equal(row.candidates.length, 1); assert.equal(row.rejectionReasons.length, 1); assert.equal(row.quotaSnapshot.providers.claude.windows.length, 1);
});


test('trace lock is bounded and busy writes no row', async () => {
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-lock-'));
  const path = routingTracePath(home, process.cwd());
  mkdirSync(path + '.lock', { recursive: true });
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', '{}', '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Routing trace is busy/);
  assert.equal(result.stdout, '');
  assert.throws(() => readFileSync(path));
});

test('invalid evidence and empty role remain unknown', async () => {
  const { runRecordTraceCli, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-evidence-'));
  await runRecordTraceCli({ payload: JSON.stringify({ role: '', effectiveLaunch: { evidence: 'bogus' } }) }, { homeDir: home, resolveRoot: async () => home });
  const row = JSON.parse(readFileSync(routingTracePath(home, home), 'utf8'));
  assert.equal(row.role, 'unknown'); assert.equal(row.effectiveLaunch.evidence, 'unknown');
});

test('exec records only after close and preserves failures', async () => {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Readable } = await import('node:stream');
  for (const mode of ['success', 'failure', 'spawn', 'trace', 'validation']) {
    const home = mkdtempSync(join(tmpdir(), 'trace-exec-evidence-')), rows = [], out = [], err = [];
    let closed = false, spawned = false;
    const code = await runTeamExecCli({ provider: 'codex', model: mode === 'validation' ? '' : 'gpt-test', noRecord: true }, {
      homeDir: home, resolveRoot: async () => home, stdin: Readable.from(['task']), stdout: { write: x => out.push(String(x)) }, stderr: { write: x => err.push(String(x)) }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */
      appendRoutingTrace: async (_h, _r, row) => { assert.ok(closed || mode === 'spawn'); rows.push(row); if (mode === 'trace') throw new Error('trace unavailable'); },
      spawn: () => { spawned = true; if (mode === 'spawn') throw new Error('spawn failed'); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(); closed = true; child.emit('close', mode === 'failure' ? 3 : 0, null); }); return child; },
    });
    if (mode === 'validation') { assert.equal(spawned, false); assert.equal(rows.length, 0); continue; }
    assert.equal(spawned, true); assert.equal(code, mode === 'failure' ? 3 : mode === 'spawn' ? 1 : 0);
    assert.equal(out.join(''), mode === 'spawn' ? '' : 'answer\n');
    assert.equal(rows[0].effectiveLaunch.evidence, mode === 'spawn' ? 'requested' : mode === 'failure' ? 'dispatched' : 'confirmed');
    assert.equal(rows[0].outcome, mode === 'failure' || mode === 'spawn' ? 'failed' : 'completed');
    assert.equal(rows[0].attempts, 1);
    if (mode === 'trace') assert.match(err.join(''), /Routing trace recording failed: trace unavailable/);
  }
});

test('exec starts before a busy trace lock and preserves its result', async () => {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Readable } = await import('node:stream');
  const home = mkdtempSync(join(tmpdir(), 'trace-exec-lock-'));
  mkdirSync(routingTracePath(home, home) + '.lock', { recursive: true });
  const output = [], errors = []; let closed = false;
  const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-test', noRecord: true }, {
    homeDir: home, resolveRoot: async () => home, stdin: Readable.from(['task']), stdout: { write: x => output.push(String(x)) }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */
    spawn: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(); closed = true; child.emit('close', 0, null); }); return child; },
  });
  assert.equal(closed, true); assert.equal(code, 0); assert.equal(output.join(''), 'answer\n');
  assert.match(errors.join(''), /Routing trace recording failed: Routing trace is busy/);
  assert.throws(() => readFileSync(routingTracePath(home, home)));
});


test('stale trace locks are recovered or fail bounded through CLI', async t => {
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  for (const blocked of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), 'trace-stale-'));
    const path = routingTracePath(home, process.cwd()), lock = path + '.lock';
    mkdirSync(lock, { recursive: true });
    if (blocked) writeFileSync(join(lock, 'held'), 'held');
    utimesSync(lock, new Date(0), new Date(0));
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', '{}', '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
    if (blocked) { assert.notEqual(result.status, 0); assert.match(result.stderr, /Routing trace is busy/); assert.throws(() => readFileSync(path)); }
    else { assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(readFileSync(path, 'utf8')).schema, 'kairo.routing-trace/v2'); }
  }
});

test('exec returns child output and status when stale trace lock cannot be removed', async t => {
  const { fixture } = await import('./team-route-fixture.test.js');
  const { routingTracePath } = await import('../src/global/team/routing-trace.js');
  const f = await fixture(t), lock = routingTracePath(f.home, f.cwd) + '.lock';
  await f.cache();
  mkdirSync(lock, { recursive: true }); writeFileSync(join(lock, 'held'), 'held'); utimesSync(lock, new Date(0), new Date(0));
  const bin = join(f.home, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"child-output"}}\'\nexit 7\n', { mode: 0o755 });
  const env = { ...process.env, HOME: f.home, HARNESS_HOME: f.home, PATH: bin + ':' + process.env.PATH };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'exec', '--cwd', f.cwd, '--provider', 'codex', '--model', 'gpt-a', '--no-record'], { env, input: 'task', encoding: 'utf8' });
  assert.equal(result.status, 7, result.stderr); assert.equal(result.stdout, 'child-output\n'); assert.match(result.stderr, /Routing trace is busy/);
  assert.throws(() => readFileSync(routingTracePath(f.home, f.cwd)));
});

test('hook pacing shape is persisted with unattributed provider windows', () => {
  const home = mkdtempSync(join(tmpdir(), 'trace-pacing-'));
  const quotaSnapshot = { ok: true, generatedAt: '2026-10-23T12:00:00Z', preferredProvider: 'codex', nextWriter: 'team-builder-codex', writerCounts: { claude: 3, codex: 1 }, providers: { claude: { tier: 'CONSERVE', expectedDeadTimeMs: 7200000, windows: [{ name: 'weekly', remainingPercent: 10, resetsAt: '2026-10-24T12:00:00Z', expectedDeadTimeMs: 7200000 }] }, codex: { tier: 'WATCH', expectedDeadTimeMs: 0, windows: [{ name: '5h', remainingPercent: 60, resetsAt: '2026-10-23T14:00:00Z', expectedDeadTimeMs: 0 }] } } };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify({ quotaSnapshot }), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const snapshot = JSON.parse(readFileSync(walk(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8')).quotaSnapshot;
  assert.equal(snapshot.attribution, 'none'); assert.equal(snapshot.providers.claude.windows[0].remainingPercent, 10); assert.equal(snapshot.providers.codex.windows[0].remainingPercent, 60);
});


test('retention uses injected time and preserves malformed lines in order', async () => {
  const { appendRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-retention-')), now = 1_800_000_000_000;
  const path = routingTracePath(home, home);
  mkdirSync(dirname(path), { recursive: true });
  const expired = JSON.stringify({ at: new Date(now - 9 * 86400000).toISOString() });
  const recent = JSON.stringify({ at: new Date(now - 86400000).toISOString() });
  writeFileSync(path, [expired, recent, 'malformed', ''].join('\n'));
  const row = await appendRoutingTrace(home, home, {}, { now: () => now });
  assert.deepEqual(readFileSync(path, 'utf8').trimEnd().split('\n'), [recent, 'malformed', JSON.stringify(row)]);
  assert.equal(row.at, new Date(now).toISOString());
});

test('lock retries use bounded fake time and recover removable stale locks', async () => {
  const { appendRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  for (const mode of ['live', 'blocked', 'removable']) {
    const home = mkdtempSync(join(tmpdir(), 'trace-fake-lock-')), path = routingTracePath(home, home), lock = path + '.lock';
    mkdirSync(lock, { recursive: true });
    if (mode === 'blocked') writeFileSync(join(lock, 'held'), 'held');
    const fixedNow = 1_800_000_000_000;
    utimesSync(lock, new Date(mode === 'live' ? fixedNow : 0), new Date(mode === 'live' ? fixedNow : 0));
    let now = fixedNow, delays = 0;
    const start = now, deps = { now: () => now, delay: async ms => { delays++; assert.ok(delays <= 10); now += ms; } };
    if (mode === 'removable') {
      const row = await appendRoutingTrace(home, home, {}, deps);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), row);
      assert.equal(delays, 0);
    } else {
      await assert.rejects(appendRoutingTrace(home, home, {}, deps), /Routing trace is busy/);
      assert.equal(now - start, 200);
      assert.equal(delays, 10);
      assert.throws(() => readFileSync(path));
    }
  }
});

const claudeAvailable = !spawnSync('claude', ['--version']).error;

test('hook-emitted trace payload persists its routed metadata', { skip: claudeAvailable ? false : 'claude executable is not available' }, async () => {
  const { appendRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-hook-integration-'));
  const result = spawnSync('claude', ['plugin', 'test', 'integrations/claude-code/kairo-router'], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = (result.stdout + '\n' + result.stderr).split('\n').find(value => value.startsWith('KAIRO_TRACE_PAYLOAD='));
  assert.ok(line, 'hook test must emit its exact trace payload');
  const payload = JSON.parse(line.slice('KAIRO_TRACE_PAYLOAD='.length));
  await appendRoutingTrace(home, home, payload);
  const row = JSON.parse(readFileSync(routingTracePath(home, home), 'utf8'));
  assert.deepEqual(row.candidates, [{ provider: 'claude', model: 'sonnet' }, { provider: 'codex', model: 'gpt-a' }]);
  assert.deepEqual(row.rejectionReasons, [{ provider: 'codex', model: 'gpt-a', reason: 'quota' }]);
  assert.equal(row.selectionReason, 'selected');
  assert.equal(row.policyVersion.strategyFingerprint, 'strategy-1');
});

const walkFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walkFiles(join(dir, e.name)) : [join(dir, e.name)]);
function recordTraces(...payloads) {
  const home = mkdtempSync(join(tmpdir(), 'trace-identity-'));
  for (const payload of payloads) {
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', process.cwd()], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, '');
  }
  return readFileSync(walkFiles(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8').trim().split('\n').map(JSON.parse);
}
const HAIKU_45 = 'claude-haiku-4-5-20251001';
const launchPayload = { source: 'hook', traceId: 'trace-haiku-0001', role: 'Explorer', selectedProvider: 'claude', selectedModel: HAIKU_45, routingDecision: { kind: 'valid' }, effectiveLaunch: { agent: 'team-explorer', provider: 'claude', model: 'haiku', evidence: 'requested' } };

test('Haiku 4.5 selected, haiku sent, claude-haiku-5-5 observed: version mismatch linked to one launch row', () => {
  const rows = recordTraces(launchPayload, { ...launchPayload, source: 'observation', observedProvider: 'claude', observedModels: ['claude-haiku-5-5', 'claude-haiku-5-5'] });
  assert.equal(rows.filter(r => r.source === 'hook').length, 1);
  const [launch, observed] = rows;
  assert.equal(launch.fallbackDetected, null); assert.equal(launch.identityStatus, 'unverified'); assert.equal(launch.traceId, 'trace-haiku-0001');
  assert.equal(observed.source, 'observation'); assert.equal(observed.traceId, launch.traceId);
  assert.deepEqual([observed.requestedModelId, observed.dispatchedModelAlias, observed.observedModelId, observed.identityStatus, observed.identityDivergence], [HAIKU_45, 'haiku', 'claude-haiku-5-5', 'mismatch', 'version']);
  assert.equal(observed.fallbackDetected, true); assert.match(observed.fallbackReason, /version.*claude-haiku-4-5-20251001.*claude-haiku-5-5/i);
  assert.deepEqual([observed.effectiveLaunch.model, observed.effectiveLaunch.evidence], ['claude-haiku-5-5', 'confirmed']);
});

test('observation divergence: provider, family, matched alias, and no evidence', () => {
  const observe = (models, extra = {}) => recordTraces({ ...launchPayload, source: 'observation', observedProvider: 'claude', observedModels: models, ...extra })[0];
  assert.equal(observe(['claude-sonnet-5-5']).identityDivergence, 'family');
  assert.equal(observe(['gpt-6.1-sol'], { observedProvider: 'codex' }).identityDivergence, 'provider');
  const plain = observe(['claude-haiku-5-5'], { selectedModel: 'haiku' });
  assert.deepEqual([plain.identityStatus, plain.fallbackDetected, plain.fallbackReason], ['matched', false, null]);
  const none = observe([]);
  assert.deepEqual([none.identityStatus, none.fallbackDetected, none.observedModelId], ['unverified', null, null]);
});

test('a launch row never claims an observation, even when the payload offers one', () => {
  const [row] = recordTraces({ ...launchPayload, observedModels: ['claude-haiku-5-5'] });
  assert.deepEqual([row.source, row.identityStatus, row.observedModelId], ['hook', 'unverified', null]);
});

test('observation row persists only the fixed identityReason values', () => {
  const obs = { ...launchPayload, source: 'observation', observedProvider: 'claude', observedModels: [] };
  const rows = recordTraces({ ...obs, identityReason: 'unreadable' }, { ...obs, identityReason: 'no-model' }, { ...obs, identityReason: 'ENOENT: /Users/x/secret/transcript.jsonl' }, obs);
  assert.deepEqual(rows.map(r => r.identityReason), ['unreadable', 'no-model', null, undefined]);
  assert.equal(JSON.stringify(rows).includes('/Users/x/secret'), false);
});

test('C4 only core resolution may link a trace; legacy rows remain unchanged', async () => {
  const { appendRoutingTrace, runRecordTraceCli, routingTracePath, buildRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const { identityTask } = await import('./task-identity.test.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-task-'));
  await identityTask(home);
  const forged = { taskId: 'missing', taskIdStatus: 'linked', taskIdentity: { taskId: 'task-1', taskIdStatus: 'linked' }, executionId: 'execution-123', source: 'architect' };
  const result = await runRecordTraceCli({ payload: JSON.stringify(forged) }, { homeDir: home, resolveRoot: async () => home });
  assert.deepEqual([result.taskId, result.taskIdStatus, result.executionId, result.source], [null, 'not_found', 'execution-123', 'architect']);
  const forgedBuild = buildRoutingTrace(forged);
  assert.deepEqual([forgedBuild.taskId, forgedBuild.taskIdStatus], [null, 'absent']);
  const path = routingTracePath(home, home), at = new Date().toISOString();
  const legacy = { schema: 'kairo.routing-trace/v2', at, traceId: 'old-trace', taskId: null, source: 'hook' };
  writeFileSync(path, JSON.stringify(legacy) + '\n');
  await appendRoutingTrace(home, home, { taskId: 'task-1', executionId: 'execution-123' });
  await appendRoutingTrace(home, home, {});
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows[0], legacy);
  assert.deepEqual([rows[1].taskId, rows[1].taskIdStatus, rows[1].executionId], ['task-1', 'linked', 'execution-123']);
  assert.deepEqual([rows[2].taskId, rows[2].taskIdStatus, rows[2].executionId], [null, 'absent', null]);
  assert.equal(process.exitCode ?? 0, 0);
});


test('core governance ignores forged payloads and validates outcome and parent identity', async () => {
  const { appendRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-governance-'));
  for (const [source, agent, kind, override, expected] of [
    ['hook', 'team-builder', 'invalid', false, 'degraded'],
    ['outcome', 'team-builder', 'absent', false, 'degraded'],
    ['observation', 'team-builder', 'valid', true, 'override'],
    // Step 4: team-verifier now resolves to the Change Verifier catalog role, so it is classified like any catalog agent; an unmapped name stays observable.
    ['hook', 'team-astronomer', 'valid', true, 'observable'],
    ['outcome', 'team-astronomer', 'absent', false, 'observable'],
    ['hook', 'team-verifier', 'valid', true, 'override'],
    ['hook', 'team-researcher', 'valid', false, 'governed'],
    ['hook', 'team-builder', 'denied', true, 'denied'],
    ['exec', 'kairo-codex', 'absent', false, 'governed'],
    ['architect', 'anything', 'absent', false, 'governed'],
    ['hook', 'team-builder', 'valid', false, 'governed'],
  ]) {
    const row = await appendRoutingTrace(home, home, { source, agent, routingDecision: { kind }, override,
      governance: 'FORGED', parentExecutionId: 'execution-123', outcome: 'stopped' });
    assert.equal(row.governance, expected);
    assert.equal(row.source, source); assert.equal(row.outcome, 'stopped');
    assert.equal(row.parentExecutionId, 'execution-123');
  }
  for (const outcome of ['completed', 'failed', 'exhausted', 'stopped', 'unknown', 'forged']) {
    const row = await appendRoutingTrace(home, home, { source: 'outcome', outcome, parentExecutionId: 'bad/id' });
    assert.equal(row.outcome, outcome === 'forged' ? 'unknown' : outcome);
    assert.equal(row.parentExecutionId, null);
  }
  mkdirSync(join(home, '.kairo'), { recursive: true });
  // The catalog reports unreadability as warnings instead of throwing.
  writeFileSync(join(home, '.kairo', 'roles.json'), '{');
  const { loadProjectRoleCatalog } = await import('../src/global/intelligence/role-catalog.js');
  const catalog = loadProjectRoleCatalog({ projectRoot: home });
  assert.ok(catalog.warnings.length, 'malformed catalog fixture must be detected');
  assert.equal((await appendRoutingTrace(home, home, { governance: 'FORGED' })).governance, null);
});

const FORGED_THREAD = '019e0000-aaaa-7bbb-8ccc-0123456789ab';
const forgedEvidence = () => ({ provider: 'codex', status: 'controlled', providerVerified: true, requestedModelId: 'gpt-a', servedModelId: null,
  modelVerified: false, threadId: FORGED_THREAD, executionId: 'execution-1234', source: 'runtime-rollout', reasons: [] });
const execBase = { source: 'exec', selectedProvider: 'codex', selectedModel: 'gpt-a', routingDecision: { kind: 'caller_selected' }, effectiveLaunch: { provider: 'codex', model: 'gpt-a', evidence: 'confirmed' } };
const genuineEvidence = async (preflight = { untrusted: ['proxy-enabled'], unavailable: [] }) => (await import('../src/global/team/codex-provider-evidence.js')).classifyCodexExecution({
  preflight, requestedModel: 'gpt-a', executionId: 'execution-1234', cwd: tmpdir(), codexHome: join(tmpdir(), 'no-such-codex-home'), result: { code: 1, stdout: '' } });
// The v1 launch record repeats the row's time and trace id (random per row), so those copies are normalized too.
const stable = row => {
  const { at, traceId, launchRecord, ...rest } = row;
  return launchRecord ? { ...rest, launchRecord: { ...launchRecord, at: null, executionId: null, recommended: launchRecord.recommended && { ...launchRecord.recommended, evidenceRefs: [] } } } : rest;
};

test('R2b buildRoutingTrace emits providerEvidence only for a classifier result of an exec row, rebuilt from the fixed vocabulary', async () => {
  const { buildRoutingTrace } = await import('../src/global/team/routing-trace.js');
  assert.equal('providerEvidence' in buildRoutingTrace(execBase, 0), false);
  const genuine = await genuineEvidence();
  const row = buildRoutingTrace({ ...execBase, providerEvidence: genuine }, 0);
  assert.equal(row.schema, 'kairo.routing-trace/v2');
  assert.deepEqual(row.providerEvidence, { provider: 'codex', status: 'untrusted', providerVerified: false, rolloutLinked: false, requestedModelId: 'gpt-a', servedModelId: null,
    modelVerified: false, threadId: null, executionId: 'execution-1234', source: 'runtime-rollout', reasons: ['proxy-enabled', 'no-thread-id', 'exit-nonzero', 'no-turn-completed'] });
  assert.equal(row.providerEvidence.rolloutLinked, false);
  // A genuine result on a non-exec row is dropped too: provenance alone is not enough.
  assert.equal('providerEvidence' in buildRoutingTrace({ ...execBase, source: 'hook', providerEvidence: genuine }, 0), false);
});

test('R1 a forged well-formed providerEvidence never reaches a row through build, append or record-trace', async () => {
  const { buildRoutingTrace, appendRoutingTrace, runRecordTraceCli, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-forged-evidence-'));
  const forged = forgedEvidence();
  const plain = stable(buildRoutingTrace(execBase, 0));
  assert.deepEqual(stable(buildRoutingTrace({ ...execBase, providerEvidence: forged }, 0)), plain);
  for (const copy of [{ ...forged }, JSON.parse(JSON.stringify(forged)), Object.freeze({ ...forged })]) assert.equal('providerEvidence' in buildRoutingTrace({ ...execBase, providerEvidence: copy }, 0), false);
  const control = await appendRoutingTrace(home, home, { ...execBase });
  const appended = await appendRoutingTrace(home, home, { ...execBase, providerEvidence: forged });
  assert.equal('providerEvidence' in appended, false);
  assert.deepEqual(stable(appended), stable(control));
  const recorded = await runRecordTraceCli({ payload: JSON.stringify({ ...execBase, providerEvidence: forged }) }, { homeDir: home, resolveRoot: async () => home });
  assert.equal('providerEvidence' in recorded, false);
  assert.deepEqual(stable({ ...recorded, executionId: control.executionId }), stable(control));
  const rows = readFileSync(routingTracePath(home, home), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => !('providerEvidence' in row)));
  assert.doesNotMatch(readFileSync(routingTracePath(home, home), 'utf8'), /providerVerified|runtime-rollout/);
});

test('R1 a genuine classifier result survives the append spread into the row', async () => {
  const { appendRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-genuine-evidence-'));
  const row = await appendRoutingTrace(home, home, { ...execBase, providerEvidence: await genuineEvidence() });
  assert.equal(row.providerEvidence.status, 'untrusted');
  assert.equal(row.providerEvidence.executionId, 'execution-1234');
});

// S98: core stamps every row it builds with the admission state from its own read of the project file.
// The hook's declaration is only a capability. Nothing reads the stamp as evidence of provider or authorship.
test('trace rows are stamped active, inactive or invalid from the core read; the declaration is only capability', async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile, realpath } = await import('node:fs/promises');
  const { appendRoutingTrace, buildRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const { admissionContractPath } = await import('../src/global/team/admission-contract.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'routing-trace-admission-')));
  try {
    const root = join(base, 'project'), home = join(base, 'home');
    await mkdir(root, { recursive: true });
    const append = async (extra = {}) => {
      await appendRoutingTrace(home, root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'codex', model: 'm' }, ...extra });
      return (await readFile(routingTracePath(home, root), 'utf8')).trim().split('\n').map(JSON.parse).at(-1);
    };
    const write = async value => { await mkdir(join(admissionContractPath(home, root), '..'), { recursive: true }); await writeFile(admissionContractPath(home, root), value); };
    // Absent file: inactive, with or without a declaration.
    assert.equal((await append()).admissionContract, 'inactive');
    assert.equal((await append({ admissionContract: 1 })).admissionContract, 'inactive');
    // Active file: the hook row is active only with the declaration; core-owned exec rows follow the file alone.
    await write(JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
    assert.equal((await append()).admissionContract, 'inactive');
    assert.equal((await append({ admissionContract: 1 })).admissionContract, 'active');
    assert.equal((await append({ source: 'exec' })).admissionContract, 'active');
    // The declaration is never persisted raw.
    assert.equal('declared' in (await append({ admissionContract: 1 })), false);
    // Invalid configuration is recorded as invalid whatever is declared.
    await write('{broken');
    assert.equal((await append({ admissionContract: 1 })).admissionContract, 'invalid');
    // buildRoutingTrace without a stamp leaves the row shape of earlier callers untouched.
    assert.equal('admissionContract' in buildRoutingTrace({ source: 'hook' }, Date.now(), undefined, null), false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('trace rows carry claimedTaskId only for not_found and unreadable task markers', async () => {
  const { mkdtemp, mkdir, rm, readFile, realpath } = await import('node:fs/promises');
  const { appendRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'routing-trace-claimed-')));
  try {
    const root = join(base, 'project'), home = join(base, 'home');
    await mkdir(join(root, '.ai', 'tasks', 'broken'), { recursive: true });
    for (const taskId of ['task-missing', 'broken', 'bad id', undefined]) {
      await appendRoutingTrace(home, root, { source: 'hook', role: 'Builder', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'codex', model: 'm' }, taskId });
    }
    const rows = (await readFile(routingTracePath(home, root), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(row => row.taskIdStatus), ['not_found', 'unreadable', 'invalid', 'absent']);
    assert.deepEqual(rows.map(row => row.claimedTaskId), ['task-missing', 'broken', undefined, undefined]);
    assert.ok(!JSON.stringify(rows).includes('bad id'));
  } finally { await rm(base, { recursive: true, force: true }); }
});

// ---- C2: enforcement and exhausted-provider risk ----
test('C2 trace: enforcement tells a denial applied to the launch from a Router decision the host did not enforce', async () => {
  const { buildRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const build = input => buildRoutingTrace({ source: 'hook', role: 'Builder', ...input }, Date.now(), undefined, null);
  assert.equal(build({ routingDecision: { kind: 'denied', reason: 'no' } }).enforcement, 'prevented');
  // The core derives it from the decision kind: a payload cannot claim prevention for a launch that ran.
  assert.equal('enforcement' in build({ routingDecision: { kind: 'valid' }, enforcement: 'prevented' }), false);
  assert.equal(build({ routingDecision: { kind: 'absent' }, enforcement: 'not_prevented' }).enforcement, 'not_prevented');
  assert.equal(build({ routingDecision: { kind: 'denied' }, enforcement: 'not_prevented' }).enforcement, 'prevented');
  // Earlier callers keep their row shape.
  assert.equal('enforcement' in build({ routingDecision: { kind: 'valid' } }), false);
});

test('C2 trace: exhaustedProviderRisk comes only from the core\'s own read of a current marker, for the launched provider', async () => {
  const { mkdtemp, mkdir, writeFile, rm, readFile, realpath } = await import('node:fs/promises');
  const { appendRoutingTrace, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const { appendOutcomeRecord } = await import('../src/global/team/launch-ledger.js');
  const { admissionContractPath } = await import('../src/global/team/admission-contract.js');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'routing-trace-risk-')));
  try {
    const root = join(base, 'project'), home = join(base, 'home');
    await mkdir(root, { recursive: true });
    const append = async (extra = {}) => {
      await appendRoutingTrace(home, root, { source: 'hook', role: 'Builder', agent: 'Builder', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'codex', model: 'm' }, ...extra });
      return (await readFile(routingTracePath(home, root), 'utf8')).trim().split('\n').map(JSON.parse).at(-1);
    };
    assert.equal('exhaustedProviderRisk' in await append(), false);
    await appendOutcomeRecord(home, root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', status: 'exhausted', reason: 'codex usage limit' });
    for (const contract of [null, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }), '{broken']) {
      if (contract !== null) { await mkdir(join(admissionContractPath(home, root), '..'), { recursive: true }); await writeFile(admissionContractPath(home, root), contract); }
      const risky = await append();
      assert.equal(risky.exhaustedProviderRisk.provider, 'codex');
      assert.ok(Number.isFinite(Date.parse(risky.exhaustedProviderRisk.expiresAt)));
      assert.ok(!JSON.stringify(risky.exhaustedProviderRisk).includes('usage limit'));
    }
    assert.equal('exhaustedProviderRisk' in await append({ effectiveLaunch: { provider: 'claude', model: 'm' } }), false);
    assert.equal('exhaustedProviderRisk' in await append({ routingDecision: { kind: 'denied' } }), false);
    assert.equal('exhaustedProviderRisk' in await append({ source: 'outcome', outcome: 'exhausted' }), false);
    assert.equal('exhaustedProviderRisk' in await append({ effectiveLaunch: { provider: 'claude', model: 'm' }, exhaustedProviderRisk: { provider: 'codex' } }), false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

// ---- C3: an unauthenticated gentle-ai name claim ----
test('C3 trace: a name claim is labelled, governance is observable and the provider comes from the name\'s vendor', async () => {
  const { buildRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const { loadProjectRoleCatalog } = await import('../src/global/intelligence/role-catalog.js');
  const catalog = loadProjectRoleCatalog({ projectRoot: process.cwd() });
  assert.deepEqual(catalog.warnings, []);
  const input = { source: 'hook', agent: 'review-risk', nameClaim: true, routingDecision: { kind: 'caller_selected', code: 'GENTLE_NAME_CLAIM', reason: 'unauthenticated gentle-ai name claim' },
    effectiveLaunch: { agent: 'review-risk', provider: 'claude', evidence: 'unknown' } };
  const claim = buildRoutingTrace(input, Date.now(), undefined, catalog);
  assert.deepEqual([claim.governance, claim.nameClaim, claim.effectiveLaunch.provider, claim.fallbackDetected, claim.routingDecision.code], ['observable', 'unauthenticated', 'claude', null, 'GENTLE_NAME_CLAIM']);
  // Only the core-recognized flag labels a row; the same agent without it keeps its ordinary governance and shape.
  const plain = buildRoutingTrace({ ...input, nameClaim: undefined }, Date.now(), undefined, catalog);
  assert.equal('nameClaim' in plain, false);
  assert.notEqual(plain.governance, 'observable');
  assert.equal('nameClaim' in buildRoutingTrace({ ...input, nameClaim: 'unauthenticated' }, Date.now(), undefined, catalog), false);
});

test('exec trace rows carry session only from the closed set verified|unverified and only for exec; others are dropped', async () => {
  const { buildRoutingTrace } = await import('../src/global/team/routing-trace.js');
  const exec = { source: 'exec', role: 'Builder', agent: 'kairo-codex', selectedProvider: 'codex', selectedModel: 'gpt-test', effectiveLaunch: { agent: 'kairo-codex', provider: 'codex', model: 'gpt-test' } };
  assert.equal(buildRoutingTrace({ ...exec, session: 'unverified' }, Date.now()).session, 'unverified');
  assert.equal(buildRoutingTrace({ ...exec, session: 'verified' }, Date.now()).session, 'verified');
  for (const session of ['chatgpt', '', 3, null, undefined, { x: 1 }]) assert.equal('session' in buildRoutingTrace({ ...exec, session }, Date.now()), false, String(session));
  assert.equal('session' in buildRoutingTrace({ ...exec, source: 'hook', session: 'verified' }, Date.now()), false, 'a hook row never claims a session');
});

test('record-trace persists the effective-launch record next to the unchanged identity fields, and an older row in the file stays byte-identical', async () => {
  const { runRecordTraceCli, routingTracePath } = await import('../src/global/team/routing-trace.js');
  const home = mkdtempSync(join(tmpdir(), 'trace-launch-record-'));
  const id = '22222222-2222-4222-8222-222222222222';
  const legacy = JSON.stringify({ schema: 'kairo.routing-trace/v2', at: new Date().toISOString(), traceId: 'old-trace', taskId: null, source: 'hook', identityStatus: 'mismatch' });
  mkdirSync(dirname(routingTracePath(home, home)), { recursive: true });
  writeFileSync(routingTracePath(home, home), legacy + '\n');
  const payload = { source: 'hook', traceId: id, executionId: id, role: 'Builder', agent: 'team-builder', routingDecision: { kind: 'valid', code: 'ROUTE' },
    selectedProvider: 'claude', selectedModel: 'claude-opus-4-7', effectiveLaunch: { agent: 'team-builder', provider: 'claude', model: 'sonnet', evidence: 'requested' },
    quotaSnapshot: { generatedAt: new Date().toISOString(), stale: false, providers: { claude: { tier: 'CRITICAL', windows: [] } } } };
  const row = await runRecordTraceCli({ payload: JSON.stringify(payload) }, { homeDir: home, resolveRoot: async () => home });
  assert.equal(row.launchRecord.executionId, id);
  assert.equal(row.launchRecord.requested.reassignment.reasonCode, 'pacing_downgrade');
  assert.equal(row.launchRecord.served.id, null);
  assert.equal(row.requestedModelId, 'claude-opus-4-7');
  assert.equal(row.identityStatus, 'unverified');
  const lines = readFileSync(routingTracePath(home, home), 'utf8').trim().split('\n');
  assert.equal(lines[0], legacy);
  assert.deepEqual(JSON.parse(lines[1]).launchRecord, row.launchRecord);
});

// ---- L1: a containment redirect is traced as such, never as an acknowledged-seat override ----
const traceRowOf = directive => {
  const home = mkdtempSync(join(tmpdir(), 'routing-trace-contain-'));
  const project = mkdtempSync(join(tmpdir(), 'routing-trace-contain-project-'));
  spawnSync('git', ['init', '-q', project]);
  const payload = { source: 'hook', agent: 'team-explorer', role: 'Explorer', routingDecision: { kind: 'operational', code: 'ROUTED_UNVERIFIED_OVERRIDE', reason: 'directive P12u' },
    selectedProvider: 'claude', selectedModel: 'sonnet', effectiveLaunch: { provider: 'claude', model: 'sonnet', agent: 'kairo-claude', evidence: 'unknown' }, directive };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', project], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  return JSON.parse(readFileSync(walk(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8').split('\n').filter(Boolean)[0]);
};
const p12u = extra => ({ row: 'P12u', action: 'redirect', reasonCode: 'ROUTED_UNVERIFIED_OVERRIDE', traceClass: 'operational', credit: { selection: 'none', independence: 'none' }, ...extra });

for (const mode of ['read-only', 'scratch-only']) test(`a ${mode} containment redirect (P12u) is traced with its containment and without override or capabilityUsed`, () => {
  const row = traceRowOf(p12u({ containment: mode }));
  assert.equal(row.directive.row, 'P12u');
  assert.equal(row.directive.consistent, true);
  assert.equal(row.directive.credit, 'none');
  assert.equal(row.directive.containment, mode);
  assert.notEqual(row.override, true, 'not an acknowledged-seat override');
  assert.notEqual(row.capabilityUsed, 'unverified', 'no capability claim');
  assert.equal(row.routingClass, 'operational');
});

test('the admission-bound P12u keeps its override and unverified-capability labels, and an unknown containment word is dropped', () => {
  const seat = traceRowOf(p12u());
  assert.equal(seat.override, true);
  assert.equal(seat.capabilityUsed, 'unverified');
  assert.equal('containment' in seat.directive, false);
  const forged = traceRowOf(p12u({ containment: 'write-anything' }));
  assert.equal('containment' in forged.directive, false, 'only the closed vocabulary is persisted');
  assert.equal(forged.override, true, 'a forged word cannot switch the seat label off');
});

// ---- L6: containment says how a launch runs, never whether it is an acknowledged seat ----
test('an admission-bound P12u that also carries a containment keeps every seat label and its containment; a containment-only redirect has no seat label', () => {
  const seat = traceRowOf(p12u({ containment: 'read-only', admissionBound: true, identityState: 'linked' }));
  assert.equal(seat.directive.row, 'P12u');
  assert.equal(seat.directive.containment, 'read-only', 'the seat stays contained');
  assert.equal(seat.override, true);
  assert.equal(seat.capabilityUsed, 'unverified');
  assert.equal(seat.routingClass, 'operational');
  assert.equal(traceRowOf(p12u({ containment: 'read-only', admissionBound: true })).override, true, 'the admission fact alone decides, not the identity word');
  const redirectOnly = traceRowOf(p12u({ containment: 'read-only', identityState: 'unlinked' }));
  assert.equal(redirectOnly.directive.containment, 'read-only');
  assert.notEqual(redirectOnly.override, true);
  assert.notEqual(redirectOnly.capabilityUsed, 'unverified');
  assert.equal(redirectOnly.routingClass, 'operational');
  const forged = traceRowOf(p12u({ containment: 'read-only', admissionBound: 'yes' }));
  assert.notEqual(forged.override, true, 'only a strict true admission fact counts');
});

// ---- L7 F3: identity is not admission. The seat labels come only from the admission fact the core carries (identity.admissionBound), never from identityState ----
// A real acknowledged seat sits in the project's approved team (Explorer on claude/sonnet, capability unverified), so the seat read can find it. The payload
// is the shape the hook sends: the directive block with its identityState; a bound launch also carries the admission fact.
import { realpathSync } from 'node:fs';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
const SEAT = { adapterId: 'claude', modelId: 'sonnet', displayName: 'sonnet', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
function seatedTraceRow(directive) {
  const home = mkdtempSync(join(tmpdir(), 'routing-trace-seat-')), project = realpathSync(mkdtempSync(join(tmpdir(), 'routing-trace-seat-project-')));
  spawnSync('git', ['init', '-q', project]);
  return writeProjectStrategy(home, project, { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp',
    projectTeam: [{ role: 'Explorer', model: SEAT, assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Explorer', adapterId: 'claude', modelId: 'sonnet' } } }] }).then(() => {
    const payload = { source: 'hook', agent: 'team-explorer', role: 'Explorer', routingDecision: { kind: 'operational', code: 'ROUTED_UNVERIFIED_OVERRIDE', reason: 'directive P12u' },
      selectedProvider: 'claude', selectedModel: 'sonnet', effectiveLaunch: { provider: 'claude', model: 'sonnet', agent: 'kairo-claude', evidence: 'unknown' }, directive };
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'record-trace', '--payload', JSON.stringify(payload), '--cwd', project], { env: { ...process.env, HOME: home, HARNESS_HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
    return JSON.parse(readFileSync(walk(home).find(p => p.endsWith('/routing-trace.jsonl')), 'utf8').split('\n').filter(Boolean)[0]);
  });
}

test('F3: a linked identity that is not admission-bound (a contained non-review role) gets the containment label and no seat label, even on an acknowledged seat', async () => {
  for (const identityState of ['linked', 'task_unreadable']) {
    const row = await seatedTraceRow(p12u({ containment: 'read-only', identityState, admissionBound: false }));
    assert.equal(row.directive.containment, 'read-only', identityState);
    assert.notEqual(row.override, true, `${identityState}: identity alone never makes an acknowledged-seat launch`);
    assert.notEqual(row.capabilityUsed, 'unverified', identityState);
    assert.equal('admissionBound' in row.directive, false, 'only a strict true is recorded');
  }
  const missing = await seatedTraceRow(p12u({ containment: 'read-only', identityState: 'linked' }));
  assert.notEqual(missing.override, true, 'a payload that does not carry the admission fact is not read as bound');
});

test('F3: an admission-bound launch keeps the seat labels from the admission fact, and a non-strict value never counts', async () => {
  const bound = await seatedTraceRow(p12u({ containment: 'read-only', identityState: 'linked', admissionBound: true }));
  assert.equal(bound.directive.admissionBound, true);
  assert.equal(bound.override, true);
  assert.equal(bound.capabilityUsed, 'unverified');
  for (const value of ['true', 1, 'yes', null]) {
    const row = await seatedTraceRow(p12u({ containment: 'read-only', identityState: 'linked', admissionBound: value }));
    assert.notEqual(row.override, true, JSON.stringify(value));
  }
});
