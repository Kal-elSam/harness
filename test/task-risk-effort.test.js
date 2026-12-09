// Owner decision 2026-12-07: `task.risk` ('high') is an optional, additive fact of kairo.launch-facts v1. It is one more signal for the existing
// chooseEffort (effort-policy.js): a task declared high-risk raises the routed role's effort by one level, only for that launch. It never changes
// admission, exclusions, the decision or the route, never raises a light-tier role, never bypasses the tight-quota lowering and never exceeds the
// model's supported list. A task that declares no risk routes exactly as before. Real core over scratch state (test/core-hook helpers); no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, REVIEWER_TEAM, SOL, SONNET, V1 } from './core-hook/helpers.js';

const { parseLaunchFacts } = await import(new URL('../src/global/team/launch-decision.js', import.meta.url).href);
const { readTeamRoute } = await import(new URL('../src/global/team/routing-input-cache.js', import.meta.url).href);

const facts = (risk, extra = {}) => ({ originalProvider: 'codex', task: { id: 'task-1', ...(risk ? { risk } : {}) }, ...extra });
const directive = (w, agent, factsValue, deps = {}) => readTeamRoute({ agent, cwd: w.dirs.project, homeDir: w.dirs.harness, activeHost: { id: 'claude-code' },
  launchProtocol: V1, launchFacts: JSON.stringify(factsValue) }, deps);
const effortOf = d => d.target?.effort ?? null;
const stripEffort = d => JSON.parse(JSON.stringify(d, (key, value) => (key === 'effort' || key === 'id' || key === 'stamps') ? undefined : value));

test('task.risk is an optional listed fact: high is kept, absent is unchanged, any other value invalidates the request', () => {
  assert.equal(parseLaunchFacts({ role: 'Builder', task: { id: 'task-1', risk: 'high' } }).facts.task.risk, 'high');
  const none = parseLaunchFacts({ role: 'Builder', task: { id: 'task-1' } });
  assert.deepEqual(none.facts.task, { id: 'task-1', kind: null }, 'a task that declares no risk parses exactly as before');
  for (const risk of ['low', 'critical', 'HIGH', 1, true, '']) assert.deepEqual(parseLaunchFacts({ role: 'Builder', task: { id: 'task-1', risk } }), { ok: false, error: 'invalid fact: task' }, String(risk));
  assert.equal(parseLaunchFacts({ role: 'Builder', task: { id: 'task-1', kind: 'review', risk: 'high' } }).facts.task.kind, 'review', 'kind keeps its own meaning');
});

test('same role and model: a high-risk task is routed one effort level above a task that declares no risk', async () => {
  const w = await matrixWorld('risk-effort', { team: BUILDER_TEAM });
  const plain = await directive(w, 'team-builder', facts());
  const risky = await directive(w, 'team-builder', facts('high'));
  assert.equal(plain.target.model, risky.target.model);
  assert.equal(plain.target.provider, risky.target.provider);
  assert.equal(effortOf(plain), 'medium');
  assert.equal(effortOf(risky), 'high');
  assert.deepEqual(risky.qualification.candidates.map(row => row.effort), ['high', 'high'], 'every qualified candidate carries the task effort');
});

test('without task.risk the directive is what it was: no risk on the task, or no task at all, gives the base effort', async () => {
  const w = await matrixWorld('risk-none', { team: BUILDER_TEAM });
  assert.equal(effortOf(await directive(w, 'team-builder', { originalProvider: 'codex' })), 'medium');
  assert.equal(effortOf(await directive(w, 'team-builder', facts())), 'medium');
});

test('a tight quota (25 percent or less) still lowers the effort, risk or not', async () => {
  const w = await matrixWorld('risk-quota', { team: BUILDER_TEAM, pools: { Builder: [SOL] } });
  await w.writeCache({ providerCapacity: { codex: { quotaRemainingPercent: 20 }, claude: { quotaRemainingPercent: 60 } } });
  assert.equal(effortOf(await directive(w, 'team-builder', facts())), 'low');
  assert.equal(effortOf(await directive(w, 'team-builder', facts('high'))), 'medium', 'risk raises one level, the tight quota lowers one');
});

test('risk never raises the effort above the levels the routed model supports', async () => {
  const w = await matrixWorld('risk-cap', { team: BUILDER_TEAM });
  const deps = { readDeclaredEfforts: async () => ['low', 'medium'] };
  assert.equal(effortOf(await directive(w, 'team-builder', facts(), deps)), 'medium');
  assert.equal(effortOf(await directive(w, 'team-builder', facts('high'), deps)), 'medium', 'medium is the highest level this model lists');
});

test('a light-tier role is not raised by task risk', async () => {
  const w = await matrixWorld('risk-light', { team: [['Explorer', SOL]], pools: { Explorer: [SOL, SONNET] } });
  const plain = await directive(w, 'team-explorer', facts());
  const risky = await directive(w, 'team-explorer', facts('high'));
  assert.equal(plain.row, 'P14');
  assert.equal(effortOf(plain), 'low');
  assert.equal(effortOf(risky), 'low');
});

test('risk changes nothing but effort: the decision, exclusions, admission and qualification are identical', async () => {
  const w = await matrixWorld('risk-admission', { team: REVIEWER_TEAM });
  await w.writer('claude', 'sonnet');
  const plain = await directive(w, 'team-reviewer', facts(null, { originalProvider: 'claude', task: { id: 'task-1', kind: 'review' } }));
  const risky = await directive(w, 'team-reviewer', facts(null, { originalProvider: 'claude', task: { id: 'task-1', kind: 'review', risk: 'high' } }));
  assert.equal(plain.identity.admissionBound, true);
  assert.deepEqual(stripEffort(risky), stripEffort(plain));
  assert.deepEqual(risky.qualification.s5Excluded, plain.qualification.s5Excluded);
  assert.notEqual(plain.action, 'keep', 'the same-provider reviewer is still redirected away from the author');
});
