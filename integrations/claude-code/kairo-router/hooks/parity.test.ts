import { expect, test } from 'claude-code/testing'
import { decidePacingRewrite, pacingContext, explicitModelVerdict } from './register'

// Pacing controls display and Claude effort, never delegated provider selection.
const status = (tier: string, dead: number) => ({ tier, expectedDeadTimeMs: dead, windows: [] })
const fixtures = [
  { claude: status('CRITICAL', 40), codex: status('CRITICAL', 0), nextWriter: 'team-builder-codex', agent: 'team-builder', model: 'opus', prompt: 'build', expected: { model: 'sonnet' } },
  { claude: status('HEALTHY', 0), codex: status('CONSERVE', 5), nextWriter: 'team-builder', agent: 'team-builder-codex', model: 'opus', prompt: 'build', expected: {} },
  { claude: status('CONSERVE', 5), codex: status('WATCH', 0), nextWriter: 'team-builder-codex', agent: 'team-researcher', model: 'opus', prompt: 'research', expected: { model: 'sonnet' } },
  { claude: status('CONSERVE', 5), codex: status('WATCH', 0), nextWriter: 'team-builder-codex', agent: 'team-builder', model: 'opus', prompt: '[no-redirect] build', expected: { model: 'sonnet' } },
  { claude: status('CONSERVE', 5), codex: status('WATCH', 0), nextWriter: 'team-builder-codex', agent: 'team-explorer', model: 'opus', prompt: 'map', expected: { model: 'sonnet' } },
] as const
for (const [i, f] of fixtures.entries()) test(`pacing effort without provider rewrite ${i}`, () => {
  expect(decidePacingRewrite({ subagent_type: f.agent, model: f.model, prompt: f.prompt }, { providers: { claude: f.claude, codex: f.codex }, nextWriter: f.nextWriter, writerCounts: { claude: 0, codex: 0 } })).toEqual(f.expected)
})
for (const name of ['review-risk', 'review-resilience', 'review-readability', 'review-reliability', 'review-refuter', 'jd-judge-a', 'jd-judge-b', 'jd-fix-agent']) test(`gentle actor stays untouched: ${name}`, () => {
  expect(decidePacingRewrite({ subagent_type: name, model: 'opus' }, { providers: { claude: status('CRITICAL', 5), codex: status('HEALTHY', 0) }, nextWriter: 'team-builder-codex' })).toEqual({})
})
// The marker is ordinary text; only an exact gentle-ai actor name is exempt from pacing.
for (const name of ['Review-Risk', 'review-risk-2', ' review-risk', 'plugin:review-risk', 'JD-JUDGE-A']) test(`near-miss actor name is not exempt from pacing: ${JSON.stringify(name)}`, () => {
  expect(decidePacingRewrite({ subagent_type: name, model: 'opus', prompt: '[no-redirect]' }, { providers: { claude: status('CRITICAL', 5), codex: status('HEALTHY', 0) }, nextWriter: 'team-builder-codex' })).toEqual({ model: 'sonnet' })
})
test('a prompt that only mentions a gentle actor name is not exempt from pacing', () => {
  expect(decidePacingRewrite({ subagent_type: 'team-builder', model: 'opus', prompt: 'ask review-risk' }, { providers: { claude: status('CRITICAL', 5), codex: status('HEALTHY', 0) }, nextWriter: 'team-builder-codex' })).toEqual({ model: 'sonnet' })
})
// Writer counts must not override per-launch Kairo routing.
for (const [agent, counts, expected] of [
  ['team-builder', { claude: 7, codex: 3 }, {}],
  ['team-builder', { claude: 6, codex: 4 }, {}],
  ['team-builder-codex', { claude: 3, codex: 7 }, {}],
  ['team-researcher', { claude: 7, codex: 3 }, {}],
] as const) test(`writer-share does not rewrite ${agent} ${counts.claude}`, () => {
  expect(decidePacingRewrite({ subagent_type: agent, model: 'sonnet' }, { providers: { claude: status('WATCH', 0), codex: status('WATCH', 0) }, preferredProvider: null, nextWriter: 'team-builder-codex', writerCounts: counts })).toEqual(expected)
})


// The Node CLI test reads this JSON block too: one reference fixture set across
// the plugin's enforced module boundary, without importing application code.
const writerChoiceFixtures = /* writer-choice-fixtures:start */
[
  { "claude": ["CRITICAL", 40, 1, -0.5], "codex": ["CRITICAL", 0, 100, -0.5], "counts": { "claude": 0, "codex": 0 }, "preferred": "codex", "writer": "team-builder-codex" },
  { "claude": ["CONSERVE", 0, 50, 0.1], "codex": ["WATCH", 0, 50, 0.1], "counts": { "claude": 0, "codex": 0 }, "preferred": "codex", "writer": "team-builder-codex" },
  { "claude": ["WATCH", 0, 20, 0.1], "codex": ["WATCH", 0, 80, 0.1], "counts": { "claude": 0, "codex": 0 }, "preferred": "codex", "writer": "team-builder-codex" },
  { "claude": ["WATCH", 0, null, 0.2], "codex": ["WATCH", 0, null, 0.1], "counts": { "claude": 0, "codex": 0 }, "preferred": "claude", "writer": "team-builder" },
  { "claude": ["WATCH", 0, null, 0.2], "codex": ["WATCH", 0, null, 0.2], "counts": { "claude": 7, "codex": 3 }, "preferred": null, "writer": "team-builder-codex" }
]
/* writer-choice-fixtures:end */
const choiceStatus = (values: (string | number | null)[]) => ({ tier: values[0] as string, expectedDeadTimeMs: values[1] as number,
  windows: [{ name: '5h', remainingPercent: 50, resetsAt: '2026-10-23T14:00:00Z', resetsInMs: 1000, exhaustionInMs: values[2], projectedRemaining: values[3] }],
})
for (const [i, f] of writerChoiceFixtures.entries()) test(`pacing writer recommendation is display-only ${i}`, () => {
  const pacing = { providers: { claude: choiceStatus(f.claude), codex: choiceStatus(f.codex) }, preferredProvider: f.preferred, nextWriter: f.writer, writerCounts: f.counts }
  expect(pacingContext(pacing)).toContain(`next writer ${f.writer}`)
  const input = { subagent_type: 'team-builder', model: 'sonnet' }
  expect(decidePacingRewrite(input, pacing)).toEqual({})
})

// An explicit model never overrides a per-task exclusion (S100), whatever pacing or quota says.
const exclusionFixtures = [
  { route: { provider: 'claude', targetModel: 'claude-opus-5-5', excludedProviders: ['claude'] }, model: 'opus', keep: false },
  { route: { provider: 'codex', targetModel: 'gpt-a', excludedProviders: ['claude'] }, model: 'sonnet', keep: false },
  { route: { provider: 'claude', targetModel: 'claude-opus-5-5', excludedProviders: ['codex'] }, model: 'opus', keep: true },
  { route: { provider: 'claude', targetModel: 'claude-opus-5-5', excludedProviders: [] }, model: 'opus', keep: true },
] as const
for (const [i, f] of exclusionFixtures.entries()) test(`explicit model respects the exclusion list ${i}`, () => {
  expect(explicitModelVerdict(f.model, { decision: 'ROUTED', ...f.route, excludedProviders: [...f.route.excludedProviders] })?.keep).toBe(f.keep)
})
