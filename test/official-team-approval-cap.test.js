// Official Team Readiness T14 carry-over: the approval scope records the shared selector's real two-roles-per-model cap
// (model-intelligence.js HARD_MODEL_ROLE_CAP), not a local copy, so a change of the cap is a material composition-policy change
// (D-OD1: "Cambio material de la política de composición: Sí.") and makes an existing approval stale. Offline fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HARD_MODEL_ROLE_CAP } from '../src/global/intelligence/model-intelligence.js';
import { approvalFingerprintOf, approvalScopeOf, evaluateOfficialApproval } from '../src/global/team/official-team-approval.js';
import { aa, runDefault } from './helpers/official-team-world.js';

const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)]
};

test('the approval scope records the selector cap (HARD_MODEL_ROLE_CAP) as policy and as a limit', async (t) => {
  assert.equal(HARD_MODEL_ROLE_CAP, 2);
  const preset = await runDefault(t, WORLD);
  const scope = approvalScopeOf(preset);
  assert.equal(scope.policy.modelRoleCap, HARD_MODEL_ROLE_CAP);
  assert.equal(scope.constraints.limits.modelRoleCap, HARD_MODEL_ROLE_CAP);
});

test('an approval recorded under another cap is stale with composition_policy_changed', async (t) => {
  const preset = await runDefault(t, WORLD);
  const scope = approvalScopeOf(preset);
  const valid = { state: 'present', record: { version: 1, approvalFingerprint: approvalFingerprintOf(scope), scope, compositionFingerprint: null } };
  assert.equal(evaluateOfficialApproval(valid, preset).state, 'valid');
  const otherCap = structuredClone(scope);
  otherCap.policy.modelRoleCap = HARD_MODEL_ROLE_CAP + 1;
  otherCap.constraints.limits.modelRoleCap = HARD_MODEL_ROLE_CAP + 1;
  const evaluated = evaluateOfficialApproval({ state: 'present', record: { version: 1, approvalFingerprint: approvalFingerprintOf(otherCap), scope: otherCap } }, preset);
  assert.equal(evaluated.state, 'stale');
  assert.ok(evaluated.staleEvents.some((event) => event.event === 'composition_policy_changed'), JSON.stringify(evaluated.staleEvents));
});
