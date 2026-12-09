import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { PLAN_REMINDER, PLAN_TABLE_SENTENCE, pacingContext, pendingVerdictReminder, planTable, staleLoadWarning } from './register'

// The router's per-prompt output varies with state, so each piece is measured for a fixed, documented input.
// A plugin test may import only its own files, so the router budgets are embedded here; the single-line literal
// below is the one test/context-budget.test.js compares with test/fixtures/context-budget.json (the budget record).
// Raise a number only together with its fixture entry and an increase record (see docs/context-budget.md).
const ROUTER_BUDGET_BYTES: Record<string, number> = {"router-plan-table":524,"router-plan-table-blocked":255,"router-plan-sentence":86,"router-plan-reminder":204,"router-pacing-line":231,"router-pacing-line-degraded":151,"router-pending-verdict":122,"router-stale-load-warning":63}

// Nine delegated roles, all ROUTED, so no wall-clock text (waiting-until times) enters the measurement.
const roles = [
  ['team-explorer', 'Haiku 5.5', 'claude'], ['team-builder', 'Sonnet 5.5', 'claude'], ['team-builder-codex', 'gpt-6.1-sol', 'codex'],
  ['team-test-runner', 'Haiku 5.5', 'claude'], ['team-plan-critic-codex', 'gpt-6-astra', 'codex'], ['team-researcher', 'Sonnet 5.5', 'claude'],
  ['team-researcher-codex', 'gpt-6.1-sol', 'codex'], ['team-reviewer-codex', 'gpt-6.1-sol', 'codex'], ['team-verifier', 'Sonnet 5.5', 'claude'],
] as const
const plan = {
  fingerprint: 'budget-fixture',
  orchestrator: { role: 'orchestrator', model: 'Opus 5.5', permission: 'default' },
  rows: roles.map(([role, displayName, provider]) => ({ role, provider, modelId: displayName, displayName, decision: 'ROUTED' })),
}
// One waiting row with a long reason (the producer's blocked-route text), rendered the way the per-prompt context renders it:
// the pane's longer reason must never reach this figure.
const blockedPlan = {
  fingerprint: 'budget-blocked',
  orchestrator: { role: 'orchestrator', model: 'Opus 5.5', permission: 'default' },
  rows: [{ role: 'Builder', provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', why: 'No role-compatible model is available for Builder. All Builders must use codex; the other provider is reserved for independent review.' }],
}
// Reset times a day or more after generatedAt always render as a date, so the length does not depend on the machine time zone.
const window = (name: string, resetsAt: string) => ({ name, remainingPercent: 80, resetsAt })
const snapshot = {
  generatedAt: '2026-11-10T12:00:00Z',
  providers: {
    claude: { tier: 'HEALTHY', expectedDeadTimeMs: 0, windows: [window('5h', '2026-11-11T12:00:00Z'), window('week', '2026-11-17T12:00:00Z')] },
    codex: { tier: 'WATCH', expectedDeadTimeMs: 5_400_000, windows: [window('5h', '2026-11-11T12:00:00Z'), window('week', '2026-11-17T12:00:00Z')] },
  },
  nextWriter: 'team-builder-codex',
}

// The degraded Pacing line (M17 final adjustment): claude has no reset time for its 5h window and codex has no data, and no next writer is selected.
const degradedSnapshot = {
  generatedAt: '2026-11-10T12:00:00Z',
  providers: {
    claude: { tier: 'HEALTHY', expectedDeadTimeMs: 0, windows: [{ name: '5h', remainingPercent: 80, resetsAt: null }, window('week', '2026-11-17T12:00:00Z')] },
    codex: { tier: null, expectedDeadTimeMs: null, windows: [] },
  },
  nextWriter: null,
}

// Fixed versions: the warning names both, so its length depends on them.
const installedPlugins = (version: string) => JSON.stringify({ version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user', version }] } })

const rendered: Record<string, string> = {
  'router-plan-table': planTable(plan),
  'router-plan-table-blocked': `${planTable(blockedPlan)}\n${PLAN_TABLE_SENTENCE}`,
  'router-plan-sentence': PLAN_TABLE_SENTENCE,
  'router-plan-reminder': PLAN_REMINDER,
  'router-pacing-line': pacingContext(snapshot),
  'router-pacing-line-degraded': pacingContext(degradedSnapshot),
  'router-pending-verdict': pendingVerdictReminder(2),
  'router-stale-load-warning': staleLoadWarning('0.2.1', installedPlugins('0.3.1')) as string,
}

test('router pieces stay within their budget for the fixed inputs', () => {
  const over: string[] = []
  for (const [id, text] of Object.entries(rendered)) {
    const limit = ROUTER_BUDGET_BYTES[id]
    if (typeof limit !== 'number') { over.push(`${id}: no budget entry`); continue }
    const bytes = new TextEncoder().encode(text).length
    if (bytes > limit) over.push(`${id}: ${bytes} bytes (${text.length} chars) exceeds budget ${limit}`)
  }
  // The message names every component over budget and where to raise it.
  if (over.length) throw new Error(`${over.join('; ')}; raise it in ROUTER_BUDGET_BYTES and test/fixtures/context-budget.json with an increase record`)
})

test('router pieces still carry the content routing, admission, review and continuity rely on', () => {
  const required: Record<string, Array<[string, string]>> = {
    'router-plan-table': [
      ['Master Orchestrator (Opus 5.5)', 'names the session model that runs inline steps'],
      ['Team tree | Model (provider) | Now', 'column header of the role-to-model rows'],
      ...roles.map(([role, displayName, provider]): [string, string] => [`${role} | ${displayName} (${provider}) | routed`, 'one role-to-model row per delegated role']),
    ],
    'router-plan-table-blocked': [['Builder | not assigned | waiting: No role-compatible model is available for Builder', 'a blocked row keeps its cause, cut at 60 characters in the model context']],
    'router-plan-sentence': [['delegated steps must use these rows', 'binds delegation to the routed models'], ['Inline steps run as Orchestrator (session model)', 'tells which steps stay inline']],
    'router-plan-reminder': [['Step | Role | Model (provider) | Inline or delegated', 'plan layout the user sees before implementation'], ['kairo team route --role ROLE', 'how delegated models are resolved when there is no table']],
    'router-pacing-line': [['Pacing:', 'line prefix the routing rules key on'], ['claude: 5h 80%', 'claude quota window'], ['codex: 5h 80%', 'codex quota window'], ['week 80%', 'weekly window'], ['next writer team-builder-codex', 'who writes next']],
    'router-stale-load-warning': [['kairo-router 0.2.1 loaded, 0.3.1 installed', 'names the loaded and the installed version'], ['restart Claude Code', 'the one action that applies the update']],
    'router-pending-verdict': [['delegated results wait for a verdict', 'continuity: unresolved delegated work'], ['kairo team verdict --agent NAME --result pass or fail', 'command that records the verdict']],
  }
  for (const [id, markers] of Object.entries(required)) {
    for (const [marker, why] of markers) {
      if (!rendered[id].includes(marker)) throw new Error(`${id}: missing ${JSON.stringify(marker)} (${why})`)
    }
  }
})

test('exported router sentences keep their previous output byte-identical', () => {
  expect(PLAN_TABLE_SENTENCE).toBe('Inline steps run as Orchestrator (session model); delegated steps must use these rows.')
  expect(PLAN_REMINDER).toBe('Before the first implementation step, show Step | Role | Model (provider) | Inline or delegated. Resolve delegated models with kairo team route --role ROLE; inline steps read Orchestrator (session model).')
  expect(pendingVerdictReminder(1)).toBe('Kairo: 1 delegated result waits for a verdict; after verifying, run kairo team verdict --agent NAME --result pass or fail.')
  expect(pendingVerdictReminder(2)).toBe('Kairo: 2 delegated results wait for a verdict; after verifying, run kairo team verdict --agent NAME --result pass or fail.')
})

// The prompt hook is driven with deterministic stubs so every string it adds to the model context is observed, not assumed.
function promptWorld(on: On) {
  const prompts: Array<{ context?: readonly string[] }> = []
  const graph = 'CodeGraph: fixture\nUse codegraph_explore for source and call flow.'
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', (_, e) => {
    if (String(e.path).endsWith('/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'kairo-router', version: '0.2.1' }) }
    if (e.path === '/home/u/.claude/plugins/installed_plugins.json') return { value: installedPlugins('0.3.1') }
    throw new Error(`unexpected read ${e.path}`)
  })
  on('process.run', (_, e) => {
    const out = (value: unknown) => ({ value: { exitCode: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '', timedOut: false } })
    switch ((e.argv as string[])[2]) {
      case 'verdict': return out([{ agent: 'team-builder' }, { agent: 'team-verifier' }])
      case 'pacing': return out({ ...snapshot, ok: true, preferredProvider: 'codex' })
      case 'routes': return out(plan)
      case 'prompt-context': return out(graph)
      default: return { value: { exitCode: 1, stdout: '', stderr: '', timedOut: false } }
    }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => { prompts.push({ ...e }); return { text: e.text } })
  return { prompts, graph }
}

test('the per-prompt additions are exactly the measured pieces, in order', async ($, on) => {
  const w = promptWorld(on)
  await $.session.start({ cwd: '/tmp/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'continue', context: ['existing'] })
  // A new addition next to these five changes this list and fails here until it is measured and listed.
  expect(w.prompts[0].context).toEqual([
    'existing',
    rendered['router-stale-load-warning'],
    rendered['router-pending-verdict'],
    `${rendered['router-plan-table']}\n${rendered['router-plan-sentence']}`,
    rendered['router-pacing-line'],
    w.graph,
  ])
})
