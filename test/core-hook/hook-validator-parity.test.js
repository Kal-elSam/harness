// The plugin sandbox allows only relative imports, so the hook carries its own copy of the directive schema check and of the
// closed matrix. This test pins the copy to the core's validator: same matrix, same constants, and the same verdict on real
// directives and on mutations of them. A difference in either direction is a defect (a hook that accepts what the core would
// reject, or one that rejects what the core issues).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { matrixWorld, BUILDER_TEAM, WORKTREE } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const core = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);

const MUTATIONS = {
  none: d => d,
  'row unknown': d => ({ ...d, row: 'P99' }), 'row lie': d => ({ ...d, row: d.row === 'P12' ? 'P14' : 'P12' }), 'action flip': d => ({ ...d, action: d.action === 'deny' ? 'keep' : 'deny' }),
  'reason lie': d => ({ ...d, reasonCode: 'CONTRACT_INACTIVE' }), 'credit up': d => ({ ...d, credit: { selection: 'provisional', independence: 'provisional' } }),
  'credit down': d => ({ ...d, credit: { selection: 'none', independence: 'none' } }), 'routing lie': d => ({ ...d, routing: { ledger: 'linked', trace: 'governed-provisional' } }),
  'trace class lie': d => ({ ...d, traceClass: 'legacy' }), 'target dropped': ({ target, ...d }) => d, 'target added': d => ({ ...d, target: { provider: 'codex', model: 'sol' } }),
  'target outside eligible': d => (d.target ? { ...d, target: { ...d.target, provider: 'opencode' } } : d), 'identity emptied': d => ({ ...d, identity: {} }),
  'identity task id on unlinked': d => ({ ...d, identity: { ...d.identity, state: 'unlinked', taskId: 'x' } }), 'qualification scorer_failed': d => ({ ...d, qualification: { state: 'scorer_failed', qualified: [], s5Excluded: [], eligible: [] } }),
  'eligible ghost': d => ({ ...d, qualification: { ...d.qualification, eligible: ['ghost'] } }), 's5 overlaps eligible': d => ({ ...d, qualification: { ...d.qualification, s5Excluded: [...d.qualification.eligible] } }),
  'exhaustion read missing': d => ({ ...d, restrictions: { confirmed: [] } }), 'exhaustion read flipped': d => ({ ...d, restrictions: { ...d.restrictions, exhaustionRead: d.restrictions.exhaustionRead === 'ok' ? 'unreadable' : 'ok' } }),
  'restriction on an eligible provider': d => ({ ...d, restrictions: { ...d.restrictions, confirmed: (d.qualification.eligible ?? []).slice(0, 1).map(provider => ({ provider, source: 'marker', verified: true, expiresAt: null })) } }),
  'activation pending': d => ({ ...d, activation: { state: 'pending', protocolVersions: [], consumers: [] } }), 'activation without hook': d => ({ ...d, activation: { ...d.activation, consumers: [] } }),
  'attempt shape': d => ({ ...d, attempt: { kind: 'teleport', replacementAllowed: 'yes' } }), 'stamps protocol': d => ({ ...d, stamps: { ...d.stamps, protocolVersion: 'x' } }),
  'stamps window inverted': d => ({ ...d, stamps: { ...d.stamps, expiresAt: d.stamps.issuedAt } }), 'stamps attempt number': d => ({ ...d, stamps: { ...d.stamps, attemptId: 7 } }),
  'stamps attempt null': d => ({ ...d, stamps: { ...d.stamps, attemptId: null } }), 'stamps session number': d => ({ ...d, stamps: { ...d.stamps, sessionId: 7 } }),
  'target model edited': d => (d.target ? { ...d, target: { ...d.target, model: 'opus' } } : d), 'candidates dropped': d => ({ ...d, qualification: { ...d.qualification, candidates: [] } }), 'candidate model edited': d => ({ ...d, qualification: { ...d.qualification, candidates: d.qualification.candidates.map(c => ({ ...c, model: 'opus' })) } }),
  'identity unlinked': d => ({ ...d, identity: { ...d.identity, state: 'unlinked', taskId: null } }), 'identity admission bound': d => ({ ...d, identity: { ...d.identity, admissionBound: true } }),
  'qualification reason edited': d => ({ ...d, qualification: { ...d.qualification, reason: 'other' } }), 'qualification reason added': d => ({ ...d, qualification: { ...d.qualification, reason: 'capability_unverified' } }),
  'candidate capability dropped': d => ({ ...d, qualification: { ...d.qualification, candidates: d.qualification.candidates.map(({ capability, ...c }) => c) } }),
  'candidate capability forged': d => ({ ...d, qualification: { ...d.qualification, candidates: d.qualification.candidates.map(c => ({ ...c, capability: 'unverified' })) } }),
  'id empty': d => ({ ...d, id: '' }), 'extra key': d => ({ ...d, injected: true }), 'schema': d => ({ ...d, schema: 'kairo.launch-directive/v2' }),
};

test('the hook copy of the matrix and its constants equal the core\'s', () => {
  assert.deepEqual(hook.MATRIX, JSON.parse(JSON.stringify(core.MATRIX)));
  assert.equal(hook.LAUNCH_DIRECTIVE_V1, core.LAUNCH_DIRECTIVE_SCHEMA);
  assert.equal(hook.LAUNCH_ENVELOPE_V1, core.LAUNCH_ENVELOPE_SCHEMA);
  assert.equal(hook.MAX_DIRECTIVE_WINDOW_MS, core.DIRECTIVE_TTL_MS, 'the longest window the hook accepts is the one the core stamps');
  assert.equal(hook.ADMISSION_STATE_V1, core.ADMISSION_STATE_SCHEMA);
});

test('the hook validator and the core validator agree on every real directive and every mutation of it', async () => {
  const corpus = [];
  const reviewer = await matrixWorld('parity-reviewer');
  const builder = await matrixWorld('parity-builder', { team: BUILDER_TEAM });
  await reviewer.writer('codex', 'sol');
  const task = { id: 'task-1' };
  corpus.push(reviewer.directive('team-reviewer-codex', { originalProvider: 'codex', task, sessionId: 's', attemptId: 'a' }).json); // P12
  corpus.push(reviewer.directive('review-risk', { originalProvider: 'claude', task, sessionId: 's', attemptId: 'a' }).json); // P12g
  corpus.push(reviewer.directive('review-risk', { originalProvider: 'codex', task, sessionId: 's', attemptId: 'a' }).json); // P10
  corpus.push(reviewer.directive('jd-judge-a', { originalProvider: 'claude', sessionId: 's', attemptId: 'a' }).json); // P4
  corpus.push(reviewer.directive('team-reviewer-codex', { originalProvider: 'claude', task: { id: 'ghost' }, sessionId: 's', attemptId: 'a' }).json); // P14
  corpus.push(builder.directive('team-builder', { originalProvider: 'codex', sessionId: 's', attemptId: 'a' }).json); // P14
  corpus.push(reviewer.directive('no-such-agent', { originalProvider: 'codex', task, sessionId: 's', attemptId: 'a' }).json); // P17: linked task, no authorized route
  await builder.exhaust('codex', 'sol');
  corpus.push(builder.directive('team-builder', { originalProvider: 'claude', sessionId: 's', attemptId: 'a' }).json); // P14 with a marker
  await builder.exhaust('claude', 'sonnet');
  corpus.push(builder.directive('team-builder', { originalProvider: 'claude', sessionId: 's', attemptId: 'a' }).json); // P16
  // P12u (declared) and the P9 answer for a caller that did not declare it, both over an acknowledged unverified manual seat.
  const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
  const seat = await matrixWorld('parity-seat', { team: [['Quality Lead', QL]], pools: { 'Quality Lead': [QL] } });
  const { readProjectStrategy, writeProjectStrategy } = await import('../../src/global/team/project-strategy-store.js');
  const strategy = await readProjectStrategy(seat.dirs.harness, seat.dirs.project);
  await writeProjectStrategy(seat.dirs.harness, seat.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } })) });
  await seat.writeCache({ models: [QL], roles: { 'Quality Lead': { pool: [QL] } } });
  await seat.writer('claude', 'sonnet');
  corpus.push(seat.directive('kairo-quality-lead', { originalProvider: 'codex', task, rows: ['P12u'], sessionId: 's', attemptId: 'a' }).json); // P12u
  corpus.push(seat.directive('kairo-quality-lead', { originalProvider: 'codex', task, sessionId: 's', attemptId: 'a' }).json); // P9, capability_unverified
  const rows = new Set(corpus.map(d => d.row));
  assert.ok(rows.size >= 6, `the corpus covers several rows: ${[...rows]}`);
  assert.ok(rows.has('P12u') && corpus.some(d => d.row === 'P9' && d.qualification.reason === 'capability_unverified'), 'the corpus holds P12u and the capability_unverified P9');
  assert.ok(rows.has('P17'), 'the corpus holds the no-authorized-route denial');
  let compared = 0;
  for (const directive of corpus) {
    assert.equal(directive.schema, core.LAUNCH_DIRECTIVE_SCHEMA, JSON.stringify(directive).slice(0, 200));
    for (const [name, mutate] of Object.entries(MUTATIONS)) {
      const candidate = mutate(structuredClone(directive));
      const a = core.validateLaunchDirective(candidate).valid, b = hook.validateDirective(candidate).valid;
      assert.equal(b, a, `${directive.row} ${name}: core ${a}, hook ${b}`);
      compared++;
    }
    assert.equal(hook.validateDirective(directive).valid, true, `${directive.row} as issued is valid in the hook`);
  }
  assert.ok(compared > 200);
  for (const junk of [null, 5, 'x', [], {}]) assert.equal(hook.validateDirective(junk).valid, core.validateLaunchDirective(junk).valid);
});
