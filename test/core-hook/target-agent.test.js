// Found by the integrated hook tests: the directive's target agent must be the agent the legacy route names (targetAgent, null
// when the launched agent stays and only a model alias changes). Naming a descriptive agent that is not in the project catalog
// made the hook rewrite a launch to an agent that does not exist, and record-outcome then failed for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, runCore } from './helpers.js';

const legacyTarget = (w, agent) => {
  const ran = runCore(w.dirs, ['team', 'route', '--agent', agent, '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--admission-contract', '1']);
  return { provider: ran.json.provider, agent: ran.json.targetAgent ?? null, model: ran.json.targetModel };
};

test('a Claude target names the same agent as the legacy route: none, so the launched agent stays', async () => {
  const w = await matrixWorld('target-agent-claude', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); // the only eligible provider is claude
  const legacy = legacyTarget(w, 'team-builder');
  assert.equal(legacy.provider, 'claude');
  const directive = w.directive('team-builder', { originalProvider: 'codex' }).json;
  assert.equal(directive.row, 'P14');
  assert.deepEqual({ provider: directive.target.provider, agent: directive.target.agent, model: directive.target.model }, legacy);
});

test('a Codex target names the same agent as the legacy route', async () => {
  const w = await matrixWorld('target-agent-codex', { team: BUILDER_TEAM });
  const legacy = legacyTarget(w, 'team-builder');
  assert.equal(legacy.provider, 'codex');
  const directive = w.directive('team-builder', { originalProvider: 'claude' }).json;
  assert.deepEqual({ provider: directive.target.provider, agent: directive.target.agent, model: directive.target.model }, legacy);
});
