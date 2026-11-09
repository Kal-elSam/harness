// Active-checkout guard: every test file registers it so a run proves the main checkout and u2-u5 stay byte-unchanged.
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotActive, ACTIVE_CHECKOUTS, cleanupScratch } from './harness.js';

export function guardActiveCheckouts() {
  let started;
  before(() => { started = snapshotActive(); });
  after(() => {
    cleanupScratch();
    const ended = snapshotActive();
    for (const path of ACTIVE_CHECKOUTS) {
      assert.equal(ended[path].head, started[path].head, `HEAD changed in ${path}`);
      assert.equal(ended[path].porcelain, started[path].porcelain, `git status --porcelain changed in ${path}`);
      assert.equal(ended[path].contentHash, started[path].contentHash, `content hash changed in ${path}`);
    }
  });
}
