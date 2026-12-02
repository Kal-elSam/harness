// 03A launch 3, unit 3: independence against the effective authors of the change, and a reviewer availability check before critical
// writes are distributed. Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (still open).
import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewIndependenceDecision, reviewIndependenceLevel, checkReviewerAvailability } from '../src/global/team/route-substitution.js';
import { effectiveAuthors } from '../src/global/team/task-authorship.js';

const codex = (modelId, extra = {}) => ({ provider: 'codex', modelId, ...extra });
const claude = modelId => ({ provider: 'claude', modelId });
const authorship = (writers, extra = {}) => ({ taskIdStatus: 'linked', writers, unknownProviderWriters: 0, coverage: 'window', relatedAnomalies: [], ...extra });
const writer = (provider, requestedModelId, extra = {}) => ({ provider, requestedModelId, executionId: `e-${provider}-${requestedModelId}`, ...extra });

test('a reviewer that matches the model an author reported is the author itself', () => {
  const { authors } = effectiveAuthors(authorship([writer('codex', 'gpt-x', { reportedModelId: 'gpt-y' })]));
  assert.equal(reviewIndependenceLevel({ reviewer: codex('gpt-y'), authors }), 'insufficient');
  assert.equal(reviewIndependenceLevel({ reviewer: codex('gpt-x'), authors }), 'insufficient');
  assert.equal(reviewIndependenceLevel({ reviewer: codex('gpt-z'), authors }), 'alternative');
});

test('a reviewer that matches the confirmed served model of an author is the author itself', () => {
  const { authors } = effectiveAuthors(authorship([writer('codex', 'gpt-x', { servedModelId: 'gpt-served' })]));
  const decision = reviewIndependenceDecision({ reviewer: codex('gpt-served'), authors, alternativeAllowed: true });
  assert.deepEqual([decision.accepted, decision.reasonCode], [false, 'self_review']);
});

test('independence is evaluated against every author: matching any one of them refuses', () => {
  const { authors } = effectiveAuthors(authorship([writer('codex', 'gpt-x'), writer('claude', 'claude-sonnet-5-5')]));
  assert.equal(reviewIndependenceLevel({ reviewer: claude('claude-sonnet-5-5'), authors }), 'insufficient');
  assert.equal(reviewIndependenceLevel({ reviewer: { provider: 'gemini', modelId: 'g' }, authors }), 'preferred');
  assert.equal(reviewIndependenceLevel({ reviewer: claude('claude-opus-5-5'), authors }), 'alternative');
});

test('a related writing anomaly counts as an author by provider', () => {
  const { authors } = effectiveAuthors(authorship([writer('codex', 'gpt-x')], { relatedAnomalies: [{ writing: true, providers: ['claude'], executionId: 'r1' }] }));
  const refused = reviewIndependenceDecision({ reviewer: claude('claude-opus-5-5'), authors, risks: ['security'], alternativeAllowed: true });
  assert.deepEqual([refused.accepted, refused.reasonCode], [false, 'independence_required']);
});

test('an incomplete authorship cannot certify a cross-provider review and still refuses self review', () => {
  const { authors, complete } = effectiveAuthors(authorship([writer('codex', 'gpt-x')], { unknownProviderWriters: 1 }));
  assert.equal(complete, false);
  const decision = reviewIndependenceDecision({ reviewer: claude('claude-sonnet-5-5'), authors, risks: ['security'], authorsComplete: complete });
  assert.deepEqual([decision.accepted, decision.reasonCode, decision.level], [false, 'authors_incomplete', 'preferred']);
  const self = reviewIndependenceDecision({ reviewer: codex('gpt-x'), authors, risks: ['security'], authorsComplete: complete });
  assert.equal(self.reasonCode, 'self_review');
  const noRisk = reviewIndependenceDecision({ reviewer: claude('claude-sonnet-5-5'), authors, authorsComplete: complete });
  assert.deepEqual([noRisk.accepted, noRisk.reasonCode], [true, 'preferred_level']);
});

test('the Security Reviewer role needs complete authorship even when the caller states no risk', () => {
  const { authors } = effectiveAuthors(authorship([writer('codex', 'gpt-x')], { unknownProviderWriters: 1 }));
  const decision = reviewIndependenceDecision({ role: 'Security Reviewer', reviewer: claude('claude-sonnet-5-5'), authors, risks: [], authorsComplete: false });
  assert.deepEqual([decision.accepted, decision.reasonCode], [false, 'authors_incomplete']);
});

test('legacy author rows without extra identities keep their levels once the authorship is stated complete; unstated, a cross-provider risk stays closed', () => {
  const authors = [codex('gpt-x')];
  assert.equal(reviewIndependenceDecision({ reviewer: claude('claude-sonnet-5-5'), authors, risks: ['security'] }).reasonCode, 'authors_incomplete');
  assert.equal(reviewIndependenceDecision({ reviewer: claude('claude-sonnet-5-5'), authors, risks: ['security'], authorsComplete: true }).reasonCode, 'preferred_level');
  assert.equal(reviewIndependenceDecision({ reviewer: codex('gpt-z'), authors, alternativeAllowed: true }).reasonCode, 'alternative_level');
  assert.equal(reviewIndependenceDecision({ reviewer: codex('gpt-x'), authors }).reasonCode, 'self_review');
  assert.equal(reviewIndependenceLevel({ reviewer: codex('gpt-x'), authors: [{ adapterId: 'codex', modelId: 'gpt-x' }] }), 'insufficient');
  assert.equal(reviewIndependenceLevel({ reviewer: codex('gpt-x'), authors: [] }), null);
});

// ---- composition: reviewer availability before critical writes ---------------------------------------------------------------

const reviewers = [{ provider: 'claude', modelId: 'claude-sonnet-5-5', available: true }, { provider: 'codex', modelId: 'gpt-r', available: false }];

test('composition keeps a critical write only for a writer that an available independent reviewer can review', () => {
  const result = checkReviewerAvailability({ candidates: [codex('gpt-x'), claude('claude-opus-5-5')], reviewers, risks: ['security'] });
  assert.equal(result.ok, false);
  assert.equal(result.critical, true);
  const [byCodex, byClaude] = result.writers;
  assert.deepEqual([byCodex.provider, byCodex.reviewable, byCodex.reviewers], ['codex', true, ['claude/claude-sonnet-5-5']]);
  assert.deepEqual([byClaude.provider, byClaude.reviewable, byClaude.reviewers], ['claude', false, []]);
  assert.deepEqual(byClaude.refusals, ['independence_required']);
  assert.deepEqual(result.blocked.map(row => row.provider), ['claude']);
});

test('an exhausted or unavailable reviewer never counts, and no reviewer blocks every critical writer', () => {
  const none = checkReviewerAvailability({ candidates: [codex('gpt-x')], reviewers: [{ provider: 'claude', modelId: 'claude-sonnet-5-5', available: false }], risks: ['security'] });
  assert.equal(none.ok, false);
  assert.deepEqual(none.writers[0].refusals, ['reviewer_unavailable']);
  assert.equal(checkReviewerAvailability({ candidates: [codex('gpt-x')], reviewers: [], risks: ['concurrency'] }).ok, false);
});

test('the role implicit risk makes a write critical without any caller risk', () => {
  const result = checkReviewerAvailability({ candidates: [codex('gpt-x')], reviewers: [], risks: [], role: 'Security Reviewer' });
  assert.deepEqual([result.critical, result.ok], [true, false]);
});

test('previous behavior holds: a write with no critical risk is distributed without a reviewer check', () => {
  const result = checkReviewerAvailability({ candidates: [codex('gpt-x')], reviewers: [], risks: [] });
  assert.deepEqual([result.critical, result.ok, result.blocked], [false, true, []]);
  assert.equal(result.writers[0].reviewable, null);
});
