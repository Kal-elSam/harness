// MA31: the service route turns a launch directive deny into a route decision. NO_AUTHORIZED_ROUTE (P17) is not resolved by waiting for a
// provider, so it answers WAIT_FOR_PROJECT_TEAM; every other deny code keeps WAIT_FOR_AVAILABLE_PROVIDER. Directives come from the real core.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createConversationService } from '../src/global/team/service.js';
import { matrixWorld } from './core-hook/helpers.js';
import { cleanupScratch } from './core-hook-t0/harness.js';

after(() => cleanupScratch());

const task = { id: 'task-1' };
const serviceFor = directive => createConversationService({ homeDir: '/unused', resolveRoot: async () => '/unused', readTeamRoute: async () => directive,
  teamProviders: ['codex', 'claude'] });
const route = (directive, context = {}) => serviceFor(directive).routeProjectExecution('Builder', '/unused', { launchProtocol: 'kairo.launch-directive/v1', taskId: 'task-1', ...context });

test('P17 NO_AUTHORIZED_ROUTE on the service route returns WAIT_FOR_PROJECT_TEAM with the cause and the next step', async () => {
  const w = await matrixWorld('service-denial-p17');
  const directive = w.directive('no-such-agent', { originalProvider: 'codex', task }).json;
  assert.equal(directive.row, 'P17');
  const result = await route(directive);
  assert.equal(result.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(result.provider, null);
  assert.equal(result.model, null);
  assert.equal(result.confirmationTarget, undefined);
  assert.equal(result.why, 'Launch denied (NO_AUTHORIZED_ROUTE, P17): the role has no authorized route in the approved team; nothing was launched. Run kairo team show.');
  assert.equal(result.launchDirective.row, 'P17');
});

test('another deny code keeps WAIT_FOR_AVAILABLE_PROVIDER and its text (P16)', async () => {
  const w = await matrixWorld('service-denial-p16');
  await w.exhaust('codex', 'sol');
  const directive = w.directive('no-such-agent', { originalProvider: 'codex' }).json;
  assert.equal(directive.row, 'P16');
  const result = await route(directive, { taskId: undefined });
  assert.equal(result.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.equal(result.why, 'Launch denied (WAIT_FOR_AVAILABLE_PROVIDER, P16).');
});
