import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/setup-harness.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { parseArgs } from '../src/cli.js';

async function fixture(t, analyze) {
  const calls = [];
  const h = await harness({ git: true, serviceDeps: {
    recoverRuns: async () => {},
    createBootstrapAnalyzerAdapter: () => ({
      checkEligibility: async () => ({ eligible: true }),
      analyze: async args => {
        calls.push(args);
        return analyze(args);
      }
    })
  } });
  t.diagnostic(`Scratch retained: ${h.root}, ${h.home}`);
  const run = async (flags = [], extra = {}) => {
    const { options } = parseArgs(['team', 'analyze', '--analyst', 'codex-model', '--yes', ...flags]);
    const output = [];
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ ...options, cwd: h.root, ...extra }, {
        homeDir: h.home, env: {}, getService: () => h.service, log: line => output.push(line)
      });
      return { result, output: output.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  return { ...h, calls, run };
}

const timeoutText = seconds => `Team analyze failed: the analyst did not finish within ${seconds} seconds. Retry with a longer limit using --timeout SECONDS, or pick another analyst with kairo team analysts.`;

test('R1: typed analyst timeout survives service and CLI in text and JSON', async t => {
  const h = await fixture(t, ({ timeoutMs }) => ({ status: 'unknown', code: 'analyst_timeout', timeoutMs, error: 'provider stopped\nPlan X not found.' }));
  for (const flags of [[], ['--json']]) {
    const p = await h.run(['--timeout', '900', ...flags]);
    assert.equal(p.exitCode, 1);
    assert.equal(p.result.code, 'analyst_timeout');
    assert.equal(p.result.timeoutMs, 900000);
    assert.equal(p.result.error, timeoutText(900));
    assert.ok(!p.output.includes('Plan X not found.'));
    if (flags.length) assert.deepEqual(JSON.parse(p.output), p.result);
    else assert.equal(p.output, timeoutText(900));
  }
});

test('R3: large multiline failure exposes only bounded redacted first line', async t => {
  const h = await fixture(t, () => { throw new Error(`Provider failed token=private-value ${'x'.repeat(400)}\n${'TRANSCRIPT_CONTENT '.repeat(5500)}`); });
  for (const flags of [[], ['--json']]) {
    const p = await h.run(flags);
    assert.equal(p.exitCode, 1);
    assert.equal(p.result.code, 'analysis_failed');
    assert.equal(typeof p.result.detail, 'string');
    assert.ok(p.result.detail.length <= 300);
    assert.match(p.result.detail, /^Provider failed/);
    assert.ok(!p.output.includes('private-value'));
    assert.ok(!p.output.includes('TRANSCRIPT_CONTENT'));
    assert.equal(p.result.error, `Team analyze failed: ${p.result.detail}. Run kairo team show or kairo doctor.`);
    if (flags.length) assert.deepEqual(JSON.parse(p.output), p.result);
    else assert.equal(p.output, p.result.error);
  }
});

test('R4: default and chosen timeout reach adapter; invalid input never runs it', async t => {
  const h = await fixture(t, () => ({ status: 'unknown', error: 'offline fixture' }));
  await h.run();
  assert.equal(h.calls[0].timeoutMs, 600000);
  await h.run(['--timeout', '900']);
  assert.equal(h.calls[1].timeoutMs, 900000);
  for (const value of ['10', 'abc']) {
    await assert.rejects(h.run(['--timeout', value]), /--timeout/);
    const invalid = await h.run(['--json'], { timeoutMs: Number(value) * 1000 });
    assert.equal(invalid.exitCode, 1);
    assert.equal(JSON.parse(invalid.output).code, 'usage_error');
    assert.match(invalid.result.error, /--timeout/);
    assert.equal(h.calls.length, 2);
  }
});

test('R4 regression: analyze without timeout still creates a draft once', async t => {
  const h = await fixture(t, () => ({ status: 'answered', answer: JSON.stringify({
    architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
    recommendedRoleNeeds: [{ role: 'Technical Lead', capabilities: ['coding'], reason: 'coding-heavy area', evidence: ['src/app.js'] }],
    uncertainties: [], evidenceReferences: ['src/app.js']
  }) }));
  const p = await h.run(['--json']);
  assert.equal(p.exitCode, 0);
  assert.equal(p.result.applied, true);
  assert.equal(JSON.parse(p.output).strategyStatus, 'draft');
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.strategy.status, 'suggested');
  assert.equal(h.calls[0].timeoutMs, 600000);
});
