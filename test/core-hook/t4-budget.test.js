// T4 hook execution budget: the per-launch time of the real core calls the hook makes (route, status, record-launch, record-trace),
// measured with the real bin/kairo.js in a child process (Node start-up included) against ledgers and traces of realistic and stress
// size, and compared with the hook's own 2000 ms timeout on each call (hooks/register.ts). Scratch only; no model runs. The numbers
// are printed as one JSON line per scenario so the report can quote them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, appendFile } from 'node:fs/promises';
import { matrixWorld, V1, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt } from './live/support.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';

guardActiveCheckouts();

const HOOK_TIMEOUT_MS = 2000;
// Real sizes counted read only from the user's harness sessions on the report date: the largest ledger 429 rows (81 KB), the largest trace 37 rows (39 KB).
const SIZES = [['real (429 ledger rows, 37 trace rows)', 429, 37, true], ['stress (10000 ledger rows, 50000 trace rows)', 10_000, 50_000, false]];
// The stress case is CPU bound: unloaded it stays under the hook timeout with a wide margin (see the report), but the full suite runs test files in
// parallel and a loaded machine multiplies it. It is strict only when run alone (T4_BUDGET_STRICT=1); in the suite it still catches an order-of-magnitude regression.
const STRICT = process.env.T4_BUDGET_STRICT === '1';
const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const stat = values => { const sorted = [...values].sort((a, b) => a - b); return { n: sorted.length, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) }; };

async function sizedWorld(label, ledgerRows, traceRows) {
  const w = await matrixWorld(label);
  await w.setContract(ENABLED);
  const act = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(act.status, 0, act.stderr);
  await w.writer('codex', 'sol');
  // One real trace row as the template for the rest.
  drive(w, { events: [agentEvent('team-builder')] });
  const tracePath = routingTracePath(w.dirs.harness, w.dirs.project);
  const template = (await readFile(tracePath, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).find(r => r.source === 'hook');
  const start = Date.now() - 3 * 24 * 3600_000;
  const ledger = [], trace = [];
  for (let i = 0; i < ledgerRows; i++) {
    const executionId = `exec-9000-${String(i).padStart(8, '0')}`, at = new Date(start + i * 1000).toISOString();
    ledger.push(JSON.stringify(i % 2 === 0
      ? { at, role: 'Builder', agent: 'team-builder', adapterId: i % 4 === 0 ? 'codex' : 'claude', modelId: i % 4 === 0 ? 'sol' : 'sonnet', source: 'launch', executionId }
      : { at, role: 'Builder', agent: 'team-builder', adapterId: i % 4 === 1 ? 'codex' : 'claude', modelId: i % 4 === 1 ? 'sol' : 'sonnet', source: 'outcome', executionId: `exec-9000-${String(i - 1).padStart(8, '0')}`, status: 'completed' }));
  }
  for (let i = 0; i < traceRows; i++) trace.push(JSON.stringify({ ...template, at: new Date(start + i * 1000).toISOString(), traceId: `t-${i}`, executionId: `exec-9100-${i}`, taskId: null }));
  await appendFile(w.ledgerPath, `${ledger.join('\n')}\n`);
  if (trace.length) await appendFile(tracePath, `${trace.join('\n')}\n`);
  return w;
}

for (const [label, ledgerRows, traceRows, alwaysStrict] of SIZES) {
  test(`budget, ${label}: every core call the hook makes per launch stays inside the hook timeout`, { timeout: 600_000 }, async () => {
    const w = await sizedWorld(`t4-budget-${ledgerRows}`, ledgerRows, traceRows);
    const events = [agentEvent('review-risk', { prompt: reviewPrompt() }), agentEvent('kairo-reviewer', { prompt: reviewPrompt() }), agentEvent('team-builder'), agentEvent('kairo-reviewer')];
    const out = drive(w, { events });
    const bySub = {};
    for (const { sub, ms } of out.timings) (bySub[sub] ??= []).push(ms);
    const critical = out.timings.filter(t => t.sub === 'route' || t.sub === 'status').map(t => t.ms);
    const perLaunch = out.outcomes.filter(o => !o.op).length;
    const summary = { size: label, launches: perLaunch, hookTimeoutMs: HOOK_TIMEOUT_MS, calls: Object.fromEntries(Object.entries(bySub).map(([k, v]) => [k, stat(v)])),
      criticalPathPerLaunchMs: Math.round(critical.reduce((a, b) => a + b, 0) / perLaunch), maxSingleCallMs: Math.max(...out.timings.map(t => t.ms)) };
    console.log(`BUDGET ${JSON.stringify(summary)}`);
    const limit = alwaysStrict || STRICT ? HOOK_TIMEOUT_MS : 8000; // documented parallel-suite tolerance only: the hook timeout is the strict bound whenever this runs alone
    for (const { sub, ms } of out.timings) assert.ok(ms < limit, `${sub} took ${ms} ms, over ${limit} ms (hook timeout ${HOOK_TIMEOUT_MS} ms)`);
    assert.ok(out.outcomes.filter(o => !o.op).every(o => o.launchedOnHost === 1 || o.denied), 'every launch was decided (launched or denied), none was lost to a timeout');
    if (alwaysStrict || STRICT) assert.ok(!out.toasts.some(t => /timed out|unavailable/i.test(String(t))), `no timeout toast: ${JSON.stringify(out.toasts)}`);
  });
}
