// B3.1a: justified_legacy classifies a historical candidate and may recommend an exception; it never authorizes using a replaced generation.
// The only authorization is an explicit Owner choice (manual pick, override seat, acknowledged locked seat), read through the one authority
// (approval-authority.js legacyAuthorizationOf). Offline and synthetic: no provider, no account, no install.
//   Analyst direction, 2026-12-03: "justified_legacy es una clasificación, no una autorización, independientemente de si su fundamento es
//   técnico o económico." / "Conserva la integridad de los fingerprints y contratos existentes."
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { LEGACY_AUTHORIZATION, eligibilityPolicyOf, legacyAuthorizationOf } from '../src/global/team/approval-authority.js';
import { approved, approvalPath, team } from './helpers/official-approval-fixture.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');

test('only a strict explicit Owner choice authorizes a replaced model; absent, unknown or partial input never does', () => {
  assert.equal(legacyAuthorizationOf(), null);
  assert.equal(legacyAuthorizationOf({}), null);
  for (const value of ['true', 1, 'yes', {}, [], null, undefined, 0, false]) {
    for (const key of ['manualPick', 'lockedSeat', 'overrideSeat']) assert.equal(legacyAuthorizationOf({ [key]: value }), null, `${key}: ${JSON.stringify(value)}`);
  }
  assert.equal(legacyAuthorizationOf({ manualPick: true }), LEGACY_AUTHORIZATION.MANUAL_PICK);
  assert.equal(legacyAuthorizationOf({ lockedSeat: true }), LEGACY_AUTHORIZATION.LOCKED_SEAT);
  assert.equal(legacyAuthorizationOf({ overrideSeat: true }), LEGACY_AUTHORIZATION.OVERRIDE_SEAT);
  // The most specific choice wins; the three names are the whole set (no per-model grant, no stored list).
  assert.equal(legacyAuthorizationOf({ manualPick: true, lockedSeat: true, overrideSeat: true }), 'manual_pick');
  assert.deepEqual(Object.values(LEGACY_AUTHORIZATION).sort(), ['locked_seat', 'manual_pick', 'override_seat']);
});

test('the wording that identifies an approval stays byte-identical: the eligibility policy text and the approved scope selector', async (t) => {
  // admits is compared with the stored policy of every approval (policy_mismatch) and selector is hashed into the Approval Fingerprint.
  assert.equal(sha(eligibilityPolicyOf({ providers: ['codex'], roles: ['Builder'] }).admits), '4c9445d081c53f57b6467542308d30991bc538b456c85bd3105c979cf2a89fd1');
  const { home } = await approved(t);
  const record = JSON.parse(await readFile(approvalPath(home), 'utf8'));
  assert.equal(sha(record.scope.policy.selector), 'd6946734a61043a9360a883033ca8be489301f0158128f0241c9e37a2ef4735d');
  // A stored approval still reads valid under the current code, so no stored approval was invalidated by the policy clarification.
  const read = (await team(home, { teamAction: 'default' })).out.approval;
  assert.equal(read.state, 'valid');
  assert.equal(read.policySource, 'recorded');
  assert.equal(read.approvalFingerprint, record.approvalFingerprint);
});
