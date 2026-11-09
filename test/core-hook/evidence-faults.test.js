// U5: evidence fault injection. Each evidence reader of the decision is made to fail, one at a time, through the same
// function the CLI reaches (readTeamRoute with a negotiated protocol, real core logic over real scratch state). A failed
// read must never produce permission or credit, per role, with and without a known restriction. P8 (the one row that
// needs the exhaustion source to fail while the scorer still works) is reached here, because on a real filesystem both
// read the same ledger file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, V1, ACTIVE } from './helpers.js';

const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);
const { validateLaunchDirective, decideLaunchDirective, MATRIX } = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);

const boom = () => { throw Object.assign(new Error('injected read failure'), { code: 'EIO' }); };
const task = { id: 'task-1' };
const hour = () => new Date(Date.now() + 3600_000).toISOString();
const bound = (w, provider) => ({ provider, state: 'confirmed', origin: 'directive-1', projectKey: w.projectKey, sessionId: 's-1', expiresAt: hour() });

async function ask(w, agent, facts, deps = {}) {
  return readTeamRoute({ agent, cwd: w.dirs.project, homeDir: w.dirs.harness, activeHost: { id: 'claude-code' }, launchProtocol: V1, launchFacts: JSON.stringify(facts) }, { teamProviders: ['codex', 'claude'], ...deps });
}

// Each reader, and the dependency that makes exactly that read fail.
const FAULTS = {
  exhaustion: { launchReaders: { readMarkers: boom } },
  authorship: { launchReaders: { readAuthorship: boom } },
  contract: { launchReaders: { readContract: boom } },
  runRecords: { listRunRecords: boom },
  manualPicks: { readManualPicks: boom },
  strategy: { readProjectStrategy: boom },
};

const SCENARIOS = [
  { role: 'linked Reviewer', agent: 'team-reviewer-codex', facts: { originalProvider: 'claude', task }, linked: true },
  { role: 'gentle review actor', agent: 'review-risk', facts: { originalProvider: 'claude', task }, linked: true },
  { role: 'Builder', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex' }, linked: false },
  { role: 'Builder with a non-review task marker', world: { team: BUILDER_TEAM }, agent: 'team-builder', facts: { originalProvider: 'codex', task }, linked: false },
];

for (const scenario of SCENARIOS) {
  for (const [fault, deps] of Object.entries(FAULTS)) {
    for (const restricted of [false, true]) {
      test(`fault ${fault} for ${scenario.role}${restricted ? ' with a known restriction' : ''}: no permission and no credit`, async () => {
        const w = await matrixWorld(`flt-${fault}`, scenario.world);
        // A known restriction the core can verify: a real marker for the original provider, and the bound declaration the hook would send back (it is what carries the restriction while the marker source cannot be read).
        if (restricted) await w.exhaust(scenario.facts.originalProvider, scenario.facts.originalProvider === 'codex' ? 'sol' : 'sonnet');
        const facts = { ...scenario.facts, ...(restricted ? { sessionId: 's-1', cachedRestrictions: [bound(w, scenario.facts.originalProvider)] } : {}) };
        const answer = await ask(w, scenario.agent, facts, deps);
        if (fault === 'contract') {
          assert.equal(answer.schema, 'kairo.launch-envelope/v1');
          assert.equal(answer.state, 'contract_corrupt', 'an unreadable contract is corrupt, never inactive');
          return;
        }
        assert.equal(validateLaunchDirective(answer).valid, true, JSON.stringify(answer));
        // No credit, no governed trace and no linked ledger row can come from a launch whose evidence failed to read.
        const evidenceFailed = fault !== 'manualPicks';
        if (evidenceFailed) {
          assert.equal(answer.credit.selection, 'none', JSON.stringify(answer));
          assert.equal(answer.credit.independence, 'none');
          assert.notEqual(answer.row, 'P12');
        }
        if (scenario.linked && evidenceFailed) {
          // An admission-bound launch whose evidence cannot be read is denied (or kept unchanged for a gentle actor under P3 or P4 rules), never redirected.
          assert.notEqual(answer.action, 'redirect', `${scenario.role} under ${fault}`);
          if (scenario.agent !== 'review-risk') assert.equal(answer.action, 'deny');
        }
        if (restricted) {
          // A known restriction on the original provider is never dropped by a failed read: it is not launched unchanged.
          if (answer.action === 'redirect') assert.notEqual(answer.target.provider, scenario.facts.originalProvider);
          assert.notEqual(answer.action, 'keep', 'the restricted original is never launched unchanged');
        }
        // The row is always a row of the matrix and its action matches the matrix.
        assert.equal(answer.action, MATRIX[answer.row].action);
      });
    }
  }
}

test('P8: linked Reviewer, exhaustion source unreadable, required set not empty: deny, no redirect, no credit', async () => {
  const w = await matrixWorld('p8');
  const d = await ask(w, 'team-reviewer-codex', { originalProvider: 'claude', task }, FAULTS.exhaustion);
  assert.equal(d.row, 'P8');
  assert.equal(d.action, 'deny');
  assert.equal(d.reasonCode, 'ADMISSION_UNAVAILABLE');
  assert.equal(d.restrictions.exhaustionRead, 'unreadable');
  assert.equal(d.credit.selection, 'none');
});

test('P8 per required provider (V2.1 hole 1): a cached restriction on codex never shows claude available while the source is unreadable', async () => {
  const w = await matrixWorld('p8-cached');
  const d = await ask(w, 'team-reviewer-codex', { originalProvider: 'claude', task, sessionId: 's-1', cachedRestrictions: [bound(w, 'codex')] }, FAULTS.exhaustion);
  assert.equal(d.row, 'P8', JSON.stringify(d));
  assert.equal(d.action, 'deny');
  assert.equal(d.credit.selection, 'none');
  assert.ok(d.restrictions.confirmed.some(r => r.provider === 'codex' && r.source === 'cached'));
});

test('P5 precedes the unreadable-exhaustion rows: an unreadable task identity with an unreadable source is P5', async () => {
  const w = await matrixWorld('p5-before-p8');
  await w.breakTask();
  const d = await ask(w, 'review-risk', { originalProvider: 'claude', task }, FAULTS.exhaustion);
  assert.equal(d.row, 'P5');
});

test('every reader failing at once still gives no permission', async () => {
  const w = await matrixWorld('flt-all');
  const everything = Object.assign({}, ...Object.entries(FAULTS).filter(([name]) => name !== 'contract').map(([, deps]) => deps), { launchReaders: { readMarkers: boom, readAuthorship: boom } });
  const d = await ask(w, 'team-reviewer-codex', { originalProvider: 'claude', task }, everything);
  assert.equal(d.action, 'deny');
  assert.equal(d.credit.selection, 'none');
});

test('validator: a directive with an unlisted combination or a forged field is invalid', async () => {
  const w = await matrixWorld('mx-validate', { team: BUILDER_TEAM });
  const good = await ask(w, 'team-builder', { originalProvider: 'codex' });
  assert.equal(validateLaunchDirective(good).valid, true);
  const mutations = {
    'credit on an operational row': d => ({ ...d, credit: { selection: 'provisional', independence: 'provisional' } }),
    'keep with a target': d => ({ ...d, action: 'keep' }),
    'redirect without a target': d => { const { target, ...rest } = d; return rest; },
    'unknown reason': d => ({ ...d, reasonCode: 'ALLOWED_BY_HOOK' }),
    'unknown row': d => ({ ...d, row: 'P99' }),
    'reason that does not match the row': d => ({ ...d, reasonCode: 'CONTINUITY_KEEP' }),
    'unknown key': d => ({ ...d, permit: true }),
    'wrong protocol': d => ({ ...d, stamps: { ...d.stamps, protocolVersion: 'kairo.launch-directive/v2' } }),
    'expiry before issue': d => ({ ...d, stamps: { ...d.stamps, expiresAt: d.stamps.issuedAt } }),
    'evidence class on an operational row': d => ({ ...d, routing: { ...d.routing, ledger: 'linked' } }),
  };
  for (const [name, mutate] of Object.entries(mutations)) assert.equal(validateLaunchDirective(mutate(good)).valid, false, name);
  assert.equal(validateLaunchDirective(null).valid, false);
  assert.equal(validateLaunchDirective('P14').valid, false);
});
