// Owner: "tamnbien esto que se ve todo mal y dsornado sin etnederse absolutamente nada" (the routes tree / pane of a blocked official team).
// A blocked official route has no model, but its approved seat does: the tree shows model, provider, effort and a short state, and the long
// reason once as a footer. JSON rows keep every existing field and the fingerprint never reads the seat.
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderTeamRoutesTree, seatDisplay, TASK_LINK_FOOTER } from '../src/global/team/team-routes-view.js';
import { routeRow, routesFingerprint } from '../src/global/team/team-plan.js';

const LONG = 'The official default team is selected and approved, but routing requires a linked task and active admission in this project. Approval alone grants no execution.';
const seat = (provider, modelId, effort, extra = {}) => ({ role: 'x', available: true, provider, modelId, effort, ...extra });
const blocked = (role, officialSeat, over = {}) => ({ role, provider: null, model: null, decision: 'OFFICIAL_TEAM_BLOCKED', why: LONG,
  reasonCode: 'official_team_execution_not_authorized', officialTeam: { seat: officialSeat }, cell: { id: 'design', name: 'Design' }, seatKind: 'worker', ...over });
const planOf = (routes) => ({ orchestrator: { role: 'Master Orchestrator', model: 'session model' }, rows: routes.map((route) => ({ ...routeRow(route), cell: route.cell, seatKind: route.seatKind })) });

test('routes tree shows each approved seat (model, provider, effort, state) and the task footer once', () => {
  const tree = renderTeamRoutesTree(planOf([
    blocked('Technical Lead', seat('claude', 'claude-opus-5-5', 'high'), { seatKind: 'lead' }),
    blocked('Explorer', seat('codex', 'gpt-6.1-terra', 'low')),
    blocked('Security Reviewer', { role: 'Security Reviewer', available: false, provider: null, modelId: null, reasonCode: 'no_candidate' }),
  ]));
  assert.match(tree, /^ {2}Technical Lead \| Opus 5\.5 \(Claude, high\) \| ready$/m);
  assert.match(tree, /^ {2}Explorer \| gpt-6\.1-terra \(Codex, low\) \| ready$/m);
  assert.match(tree, /^ {2}Security Reviewer \| no eligible model \| unavailable$/m);
  assert.doesNotMatch(tree, /unknown|not assigned|OFFICIAL_TEAM_BLOCKED|Approval alone/);
  assert.equal(tree.split(TASK_LINK_FOOTER).length, 2, 'the footer appears exactly once');
  assert.equal(TASK_LINK_FOOTER, 'Roles run when a task is linked (Kairo-Task-Id).');
});

test('a seat blocked for another reason shows a short blocked state and no task footer', () => {
  const tree = renderTeamRoutesTree(planOf([blocked('Builder', seat('claude', 'claude-sonnet-5-5', 'medium'),
    { reasonCode: 'official_team_approval_stale', why: 'The official default team is selected but its approval is stale ...' })]));
  assert.match(tree, /^ {2}Builder \| Sonnet 5\.5 \(Claude, medium\) \| blocked: approval out of date$/m);
  assert.doesNotMatch(tree, /Roles run when a task is linked/);
});

test('JSON rows keep every existing field; the seat is additive and the fingerprint ignores it', () => {
  const route = blocked('Explorer', seat('codex', 'gpt-6.1-terra', 'low'));
  const row = routeRow(route);
  const { seat: shown, ...rest } = row;
  assert.deepEqual(rest, { role: 'Explorer', provider: null, modelId: null, displayName: null, decision: 'OFFICIAL_TEAM_BLOCKED', waitUntil: null, why: LONG });
  assert.deepEqual(shown, { available: true, provider: 'Codex', model: 'gpt-6.1-terra', effort: 'low', state: 'ready', waitsForTask: true });
  assert.equal(routesFingerprint([row]), routesFingerprint([rest]));
});

test('a route without an official seat (project team) has no seat field and renders as before', () => {
  const route = { role: 'Builder', provider: 'codex', model: { modelId: 'gpt-a', displayName: 'GPT A' }, decision: 'ROUTED', why: '', cell: { id: 'implementation', name: 'Implementation' }, seatKind: 'worker' };
  assert.equal(seatDisplay(route), null);
  assert.equal('seat' in routeRow(route), false);
  assert.match(renderTeamRoutesTree(planOf([route])), /^ {2}Builder \| GPT A \(codex\) \| ROUTED$/m);
});
