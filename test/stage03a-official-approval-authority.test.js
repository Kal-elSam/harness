// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S23): the official approval reads the same approval authority as the project router
// (approval-authority.js): a seat outside the alternatives listed at approval that the shared policy admits is a recorded substitution, not a
// stale approval. Through the exported evaluator on the composed official team of a scratch home. Offline: no provider CLI, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approved, evidence, NOW, serviceFor, world } from './helpers/official-approval-fixture.js';
import { evaluateOfficialApproval, readOfficialTeamApproval, readOfficialTeamState } from '../src/global/team/official-team-approval.js';

test('S23: a seat outside the listed alternatives that the shared policy admits is a recorded substitution, not a stale approval', async (t) => {
  const { home } = await approved(t);
  const stored = await readOfficialTeamApproval(home);
  const { preset } = await readOfficialTeamState({ homeDir: home, env: {}, now: NOW }, { officialTeam: { getService: async () => serviceFor(home, world().claude), env: {}, userHome: home, evidence: evidence(world()) } });
  const newcomer = 'claude-opus-9-0';
  const moved = (tier, provider = 'claude') => ({ ...preset,
    candidates: [...preset.candidates, { provider, modelId: newcomer, efforts: { listed: [] } }],
    seats: preset.seats.map(seat => (seat.role !== 'Builder' ? seat : { ...seat, provider, modelId: newcomer, physicalKey: `${provider}::${newcomer}`,
      configurationKey: `${provider}::${newcomer}::medium`, tier, configuration: { ...seat.configuration, effort: 'medium' } })) });
  const inside = evaluateOfficialApproval(stored, moved('recommended'));
  assert.equal(inside.state, 'valid', JSON.stringify(inside.staleEvents));
  assert.deepEqual(inside.policySubstitutions.map(row => [row.role, row.physicalKey, row.rule]), [['Builder', `claude::${newcomer}`, 'policy_substitution']]);
  assert.equal(inside.compositionChanged, true, 'the composition changed; it is history, not the authority');
  // Outside the policy: no evidence of its own for the role (provisional) needs reapproval, with the gap named.
  const outside = evaluateOfficialApproval(stored, moved('provisional'));
  assert.equal(outside.state, 'stale');
  const event = outside.staleEvents.find(row => row.event === 'model_outside_authorized_set');
  assert.deepEqual([event.role, event.substitutionRule, event.policyGap], ['Builder', 'reapproval_proposal', 'evidence_insufficient']);
  assert.equal(outside.policySubstitutions, undefined);
  // Previous behavior: a seat on a provider the approval does not cover is a new provider (stale), whatever its evidence.
  const foreign = evaluateOfficialApproval(stored, moved('recommended', 'opencode-go'));
  assert.equal(foreign.state, 'stale');
  assert.ok(foreign.staleEvents.some(row => row.event === 'new_provider' && row.provider === 'opencode-go'));
  // Previous behavior: the unchanged composition is valid with no substitution.
  const same = evaluateOfficialApproval(stored, preset);
  assert.deepEqual([same.state, same.policySubstitutions, same.staleEvents], ['valid', undefined, []]);
});
