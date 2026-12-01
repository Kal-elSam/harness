// 03A launch 3, unit 5: five separate identities of one launch: requested, authorized, dispatched, reported and served. They are never
// merged: an equal id in two states proves nothing, a client report is not a served model and requested_echo never confirms a served identity.
// Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (still open).
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchIdentities, identitiesFromEffectiveLaunch, LAUNCH_IDENTITY_KEYS, assessModelIdentity, identityFields } from '../src/global/team/model-identity.js';
import { buildEffectiveLaunch } from '../src/global/team/effective-launch.js';

test('the five identities keep their own values', () => {
  const ids = launchIdentities({ requested: 'gpt-r', authorized: 'gpt-a', dispatched: 'gpt-d', reported: ['gpt-p'], served: { modelId: 'gpt-s', source: 'provider_output' } });
  assert.deepEqual(Object.keys(ids), LAUNCH_IDENTITY_KEYS);
  assert.deepEqual(LAUNCH_IDENTITY_KEYS, ['requested', 'authorized', 'dispatched', 'reported', 'served']);
  assert.deepEqual(ids.requested, { modelId: 'gpt-r' });
  assert.deepEqual(ids.authorized, { modelId: 'gpt-a' });
  assert.deepEqual(ids.dispatched, { modelId: 'gpt-d' });
  assert.deepEqual(ids.reported, { modelIds: ['gpt-p'], basis: 'client_reported' });
  assert.deepEqual(ids.served, { modelId: 'gpt-s', state: 'confirmed', source: 'provider_output' });
});

test('an equal id in the other four states never makes the served identity confirmed', () => {
  const ids = launchIdentities({ requested: 'gpt-x', authorized: 'gpt-x', dispatched: 'gpt-x', reported: ['gpt-x'] });
  assert.deepEqual(ids.served, { modelId: null, state: 'unconfirmed', source: null });
});

test('requested_echo never equals a confirmed served identity, even when it names the requested model', () => {
  const ids = launchIdentities({ requested: 'gpt-x', served: { modelId: 'gpt-x', source: 'requested_echo' } });
  assert.deepEqual(ids.served, { modelId: null, state: 'unconfirmed', source: null });
  assert.equal(launchIdentities({ requested: 'gpt-x', served: { modelId: 'gpt-x' } }).served.state, 'unconfirmed');
  assert.equal(launchIdentities({ requested: 'gpt-x', served: { modelId: 'gpt-x', source: 'made_up' } }).served.state, 'unconfirmed');
});

test('missing pieces are null or empty, never guessed from another state', () => {
  const ids = launchIdentities({ requested: 'gpt-x' });
  assert.deepEqual([ids.authorized.modelId, ids.dispatched.modelId, ids.reported.modelIds, ids.served.modelId], [null, null, [], null]);
  assert.deepEqual(launchIdentities().requested, { modelId: null });
  assert.deepEqual(launchIdentities({ reported: ['a', 'a', ' ', 7, 'b'] }).reported.modelIds, ['a', 'b']);
});

test('identities are read from an effective launch record and a ledger row, served only from a confirming source', () => {
  const record = buildEffectiveLaunch({
    trace: { source: 'hook', executionId: 'e1', role: 'Builder', effectiveLaunch: { provider: 'codex', model: 'gpt-r', authorizedModel: 'gpt-a', dispatchedModel: 'gpt-d', reportedModels: ['gpt-p'] } },
  });
  const unconfirmed = identitiesFromEffectiveLaunch(record, { observedModelId: 'gpt-r', observedSource: 'requested_echo' });
  assert.deepEqual([unconfirmed.requested.modelId, unconfirmed.authorized.modelId, unconfirmed.dispatched.modelId, unconfirmed.reported.modelIds, unconfirmed.served.state],
    ['gpt-r', 'gpt-a', 'gpt-d', ['gpt-p'], 'unconfirmed']);
  const confirmed = identitiesFromEffectiveLaunch(record, { observedModelId: 'gpt-s', observedSource: 'bridge_receipt' });
  assert.deepEqual([confirmed.served.modelId, confirmed.served.state, confirmed.served.source], ['gpt-s', 'confirmed', 'bridge_receipt']);
  assert.equal(identitiesFromEffectiveLaunch(record).served.state, 'unconfirmed');
  assert.equal(record.served.id, null, 'the effective launch record itself still names no served model');
});

test('previous behavior holds: assessModelIdentity and identityFields are unchanged', () => {
  assert.equal(assessModelIdentity({ requestedModel: 'gpt-x', observedModels: ['gpt-x'] }).identityStatus, 'matched');
  assert.equal(assessModelIdentity({ requestedModel: 'gpt-x' }).identityStatus, 'unverified');
  assert.deepEqual(identityFields({ adapterId: 'codex', modelId: 'gpt-x', observedModels: [] }), { requestedModelId: 'gpt-x', identityStatus: 'unverified' });
});
