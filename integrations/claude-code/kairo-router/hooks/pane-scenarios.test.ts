import { expect, mock, test } from 'claude-code/testing'
import { PANE_SHAPE, paneRows } from './pane'
import { PLAN_REMINDER, PLAN_TABLE_SENTENCE } from './register'

// M17 increment 3: validation scenarios. Every test goes through the registered handlers (session start, prompt submit, pane render)
// with the process runner stubbed and the clock fixed. Fixtures keep the structure of what the real commands return
// (kairo team pacing/routes/verdict/onboarding) with neutral names. Nothing reads the real time, the machine time zone or a real command.

const pane = { plugin: 'kairo-router', component: 'Pane', requestId: 'kairo', surface: 'desktop', props: { title: 'Kairo', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const

const OBSERVED = '2026-11-10T12:00:00Z'
const RESPONDED = '2026-11-10T14:05:00Z'
const NOW = Date.parse(RESPONDED)
const MIN = 60_000

// The product formats local times with these exact calls; the expected text goes through them with fixed instants, so no
// assertion contains digits that depend on the machine time zone.
const resetText = (iso: string, now: string | number) => {
  const date = new Date(iso)
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase()
    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}
const waitText = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

// Same structure as `kairo team pacing --json --no-wait`: ok, generatedAt, quotaObservedAt, stale, providers (tier, windows, expectedDeadTimeMs),
// writerCounts, preferredProvider, nextWriter. Window names are the real ones ("5h", "weekly").
const win = (name: string, remainingPercent: number, resetsAt: string | null, tier = 'HEALTHY') => ({ name, remainingPercent, resetsAt, resetsInMs: 3_600_000, projectedRemaining: 0.4, exhaustionInMs: null, tier, expectedDeadTimeMs: 0 })
const pacingOf = (extra: Record<string, unknown> = {}, providers?: Record<string, unknown>) => ({
  ok: true, generatedAt: RESPONDED, quotaObservedAt: OBSERVED, stale: false,
  providers: providers ?? {
    claude: { tier: 'HEALTHY', windows: [win('5h', 80, '2026-11-11T12:00:00Z'), win('weekly', 60, '2026-11-17T12:00:00Z')], expectedDeadTimeMs: null },
    codex: { tier: 'WATCH', windows: [win('5h', 30, '2026-11-11T14:00:00Z', 'WATCH')], expectedDeadTimeMs: null },
    'extra-provider': { tier: null, windows: [], expectedDeadTimeMs: null },
  },
  writerCounts: { claude: 0, codex: 0 }, preferredProvider: 'claude', nextWriter: 'team-builder', ...extra,
})
// Same structure as `kairo team routes --json`: one row per role (role, provider, modelId, displayName, decision, waitUntil, why, cell, seatKind).
const row = (role: string, extra: Record<string, unknown> = {}) => ({ role, provider: 'claude', modelId: 'model-alpha', displayName: 'Model Alpha', decision: 'ROUTED', waitUntil: null, why: '', cell: null, seatKind: 'worker', ...extra })
const routesOf = (rows: unknown[]) => ({ status: 'ready', rows, fingerprint: 'fp-fixture', orchestrator: { role: 'Master Orchestrator', model: 'session model', permission: 'read-only' }, escalation: { used: 0, cap: 10, remaining: 10 } })
const design = { id: 'design', name: 'Design' }, build = { id: 'build', name: 'Build' }, verify = { id: 'verify', name: 'Verify' }
const team = () => routesOf([
  row('Architect', { cell: design, seatKind: 'lead' }),
  row('Builder', { provider: 'codex', modelId: 'model-beta', displayName: 'Model Beta', cell: build }),
  row('Tester', { provider: 'codex', modelId: 'model-beta', displayName: 'Model Beta', cell: build }),
  row('Reviewer', { modelId: 'model-gamma', displayName: 'Model Gamma', cell: verify, seatKind: 'lead' }),
  row('Documenter'),
])
// What `kairo team routes --json` and `kairo team onboarding --json` return for a freshly initialized Git repository with no team.
const NO_TEAM_ROUTES = { status: 'none', rows: [], fingerprint: 'fp-none', orchestrator: { role: 'Master Orchestrator', model: 'session model', permission: 'read-only' }, escalation: { used: 0, cap: 10, remaining: 10 } }
const NO_TEAM_ASK = 'This project has no approved Kairo team, so delegation falls back to the session default model. Before any other work, ask the user one question whether to analyze the project now.'
const NOT_GIT_ASK = 'Kairo team analysis needs a Git repository. Before any other work, ask the user one question whether to run git init so Kairo can analyze this project.'
const DEFAULT_TEAM_ASK = 'An official Kairo default team is available. This team provides model and role recommendations but is not yet approved for governed delegation. You can continue working inline.'

type Reply = unknown | 'fail' | 'missing' | 'timeout' | 'throw' | 'not-json'
type Sources = { pacing?: Reply, routes?: Reply, verdict?: Reply, onboarding?: Reply, 'prompt-context'?: Reply }
type Call = { command: string, argv: string, timeoutMs: number | undefined }
const reply = (value: Reply) => {
  if (value === 'throw') throw new Error('spawn kairo ENOENT')
  if (value === 'missing') return { value: { exitCode: 127, stdout: '', stderr: 'kairo: command not found', timedOut: false } }
  if (value === 'timeout') return { value: { exitCode: 124, stdout: '', stderr: '', timedOut: true } }
  if (value === 'not-json') return { value: { exitCode: 0, stdout: 'not json {', stderr: '', timedOut: false } }
  if (value === 'fail' || value === undefined) return { value: { exitCode: 1, stdout: '', stderr: 'failed', timedOut: false } }
  return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false } }
}

// One world per test: sources are read at call time, so a test may change them between prompts.
function world(on: any, sources: Sources, now = NOW) {
  const calls: Call[] = [], prompts: Array<{ text: string, context: string[] }> = [], models: string[] = []
  const clock = mock.clock(on, { now })
  on('process.run', (_: unknown, e: any) => {
    const argv = e.argv as string[]
    calls.push({ command: argv[2], argv: argv.slice(1).join(' '), timeoutMs: e.init?.timeoutMs })
    return reply((sources as any)[argv[2]])
  })
  on('process.spawn', async function* () { models.push('process.spawn'); throw new Error('unexpected spawn') })
  for (const name of ['model.complete', 'model.classify', 'model.fork'] as const) on(name as any, () => { models.push(name); throw new Error('unexpected model call') })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: unknown, e: any) => { prompts.push({ text: e.text, context: [...(e.context ?? [])] }); return { text: e.text } })
  return { calls, prompts, models, clock, sources }
}
const start = ($: any, cwd = '/project') => $.session.start({ cwd, surface: null, isInteractive: false })
const rowsOf = async (ui: any) => (await ui.findAll({ type: 'Text' })).map((r: { text: string }) => r.text) as string[]
const PER_PROMPT = ['verdict', 'pacing', 'prompt-context', 'routes']
// Owner decision L13 item 2: readPlan checks the native target of every ROUTED row of the plan (register.ts readPlan, MA54, 7aefbedbb) with
// one `kairo team route --role R --host claude-code` call per ROUTED role, after the one `kairo team routes` call. Local, parallel, bounded to
// 2 seconds, no model tokens. The team() fixture has five ROUTED roles, so a prompt makes exactly these five calls; any increase fails.
const PLAN_ROUTE_CHECKS = [
  { command: 'route', argv: 'team route --role Architect --host claude-code --cwd /project --json', timeoutMs: 2000 },
  { command: 'route', argv: 'team route --role Builder --host claude-code --cwd /project --json', timeoutMs: 2000 },
  { command: 'route', argv: 'team route --role Tester --host claude-code --cwd /project --json', timeoutMs: 2000 },
  { command: 'route', argv: 'team route --role Reviewer --host claude-code --cwd /project --json', timeoutMs: 2000 },
  { command: 'route', argv: 'team route --role Documenter --host claude-code --cwd /project --json', timeoutMs: 2000 },
]

// Legibility rules for every scenario (item 2). The pane is a Box of Text rows with no `wrap` prop, so the host wraps a long row
// onto the rows under it (default `wrap`), at the width the host gives: `bodyColumns`, the transcript column beside a docked Pane
// (60 in the fixture above, not under our control). WIDTH is a readability bound, not a fit-in-60 claim: 100 cells keeps one fact
// (one provider's windows, one role) on at most two wrapped rows even on a 60 column dock. The one deliberate exception is a
// reason shown whole, which the pane cuts at PANE_REASON_CHARS (160): such a row is bounded by its own prefix plus that cut.
const WIDTH = 100
const REASON_ROW_WIDTH = 220
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const RAW_ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/
function legible(lines: string[], opts: { wide?: RegExp, allowUnknownWord?: boolean } = {}) {
  for (const line of lines) {
    expect(line, `control character in: ${line}`).not.toMatch(CONTROL)
    expect(line, `raw ISO timestamp in: ${line}`).not.toMatch(RAW_ISO)
    expect(line).not.toMatch(/unknown \(unknown\)/i)
    expect(line).not.toMatch(/waiting until unknown/i)
    if (!opts.allowUnknownWord) expect(line, `the word unknown in: ${line}`).not.toMatch(/\bunknown\b/i)
    const pipes = (line.match(/\|/g) ?? []).length
    expect([0, 2], `pipe-broken columns in: ${line}`).toContain(pipes)
    if (pipes === 2) for (const column of line.split('|')) expect(column.trim().length, `empty column in: ${line}`).toBeGreaterThan(0)
    expect(line.length, `row too wide (${line.length}): ${line}`).toBeLessThanOrEqual(opts.wide?.test(line) ? REASON_ROW_WIDTH : WIDTH)
  }
}
// The per-prompt additions are model-bound prose, not drawn rows: only the plan table lines inside them follow the table rules
// (columns, width). Every line follows the content rules (no control character, raw timestamp, "unknown" word or phrase).
// The Pacing line and the planning reminder use pipes and sentences by design, and are not width-bound (the model reads them, no one wraps them).
const TABLE_LINE = /^( {2}\S.* \| .* \| .*|Team tree \| Model \(provider\) \| Now)$/
function promptLegible(additions: string[], opts: { allowUnknownWord?: boolean } = {}) {
  const lines = additions.flatMap(block => block.split('\n'))
  legible(lines.filter(l => TABLE_LINE.test(l)), { allowUnknownWord: opts.allowUnknownWord })
  for (const line of lines.filter(l => !TABLE_LINE.test(l))) {
    expect(line, `control character in: ${line}`).not.toMatch(CONTROL)
    expect(line, `raw ISO timestamp in: ${line}`).not.toMatch(RAW_ISO)
    expect(line).not.toMatch(/unknown \(unknown\)/i)
    expect(line).not.toMatch(/waiting until unknown/i)
    if (!opts.allowUnknownWord) expect(line, `the word unknown in: ${line}`).not.toMatch(/\bunknown\b/i)
  }
}
// A fresh render (the pane reads the clock at render), as the host draws it.
async function freshRows($: any): Promise<string[]> {
  const tree = await $.ui.render(pane)
  const out: string[] = []
  const walk = (n: any) => { if (n?.type === 'Text') out.push((n.children ?? []).join('')); for (const c of n?.children ?? []) if (c && typeof c === 'object') walk(c) }
  walk(tree)
  return out
}

// ---- a. healthy team --------------------------------------------------------------------------------------------------------------

test('a. healthy team: full pane rows and per-prompt additions', async ($, on) => {
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: [], onboarding: { ok: true, state: 'active' } })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const plan = [
    'Master Orchestrator (session model)', 'Team tree | Model (provider) | Now',
    'Design', '  Architect | Model Alpha (claude) | routed',
    'Build', '  Builder | Model Beta (codex) | routed', '  Tester | Model Beta (codex) | routed',
    'Verify', '  Reviewer | Model Gamma (claude) | routed',
    'Other', '  Documenter | Model Alpha (claude) | routed',
  ]
  const rows = await rowsOf(ui)
  expect(rows).toEqual([
    `Data: ${resetText(OBSERVED, NOW)}, 2h 5m old`,
    `claude: 5h 80% remaining (resets ${resetText('2026-11-11T12:00:00Z', RESPONDED)}), week 60% remaining (resets ${resetText('2026-11-17T12:00:00Z', RESPONDED)})`,
    `codex: 5h 30% remaining (resets ${resetText('2026-11-11T14:00:00Z', RESPONDED)})`,
    ...plan, 'Running: none', 'Verdicts: 0 pending',
  ])
  // Two providers with data; the provider with no data is not named by the plan and is hidden.
  expect(rows.join('\n')).not.toContain('extra-provider')
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0].text).toBe('hello')
  expect(w.prompts[0].context).toEqual([
    `${plan.join('\n')}\n${PLAN_TABLE_SENTENCE}`,
    `Pacing: claude: 5h 80% left (resets ${resetText('2026-11-11T12:00:00Z', RESPONDED)}), week 60% left (resets ${resetText('2026-11-17T12:00:00Z', RESPONDED)}) - no expected idle time | codex: 5h 30% left (resets ${resetText('2026-11-11T14:00:00Z', RESPONDED)}) - no expected idle time; next writer team-builder.`,
  ])
  legible(rows)
  promptLegible(w.prompts[0].context)
  await ui.unmount()
})

// ---- b. blocked role with a long producer reason ----------------------------------------------------------------------------------

test('b. blocked role: the pane shows the cause, the per-prompt context stays short', async ($, on) => {
  // Real producer text (project-router.js): "No role-compatible model is available for <role>. <band note>", decision WAIT_FOR_PROJECT_TEAM.
  const why = 'No role-compatible model is available for Builder. All Builders must use codex; the other provider is reserved for independent review.'
  const piped = 'Pool | exhausted\nsecond line of the same text'
  const w = world(on, { pacing: pacingOf(), routes: routesOf([
    row('Architect', { cell: design, seatKind: 'lead' }),
    row('Builder', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_PROJECT_TEAM', why, cell: build }),
    row('Tester', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_PROJECT_TEAM', why: piped, cell: build }),
  ]), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows.filter(r => /Builder|Tester/.test(r))).toEqual([
    `  Builder | not assigned | waiting: ${why}`,
    '  Tester | not assigned | waiting: Pool exhausted',
  ])
  expect(why.length).toBeLessThan(160)
  const context = w.prompts[0].context.join('\n')
  expect(context).toContain(`  Builder | not assigned | waiting: ${why.slice(0, 57)}...`)
  expect(context).not.toContain('independent review')
  expect(context).toContain('  Tester | not assigned | waiting: Pool exhausted')
  legible(rows, { wide: /waiting: No role/ })
  promptLegible(w.prompts[0].context)
  await ui.unmount()
})

// ---- c. waiting roles -------------------------------------------------------------------------------------------------------------

test('c. waiting roles: a valid date, no date with no reason, an invalid date with a reason', async ($, on) => {
  const until = '2026-11-10T20:00:00Z'
  const w = world(on, { pacing: pacingOf(), routes: routesOf([
    row('Architect', { cell: design, seatKind: 'lead' }),
    row('Reviewer', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', waitUntil: until, why: 'Quota window exhausted', cell: verify, seatKind: 'lead' }),
    row('Tester', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_INDEPENDENT_REVIEW', waitUntil: null, why: '', cell: build }),
    row('Documenter', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', waitUntil: 'soon', why: 'Provider paused by the user', cell: build }),
  ]), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toContain(`  Reviewer | not assigned | waiting until ${waitText(until)}`)
  expect(rows).toContain('  Tester | not assigned | waiting: No information')
  expect(rows).toContain('  Documenter | not assigned | waiting: Provider paused by the user')
  legible(rows)
  promptLegible(w.prompts[0].context)
  expect(w.prompts[0].context.join('\n')).toContain('  Tester | not assigned | waiting: No information')
  await ui.unmount()
})

// ---- d. provider with no data -----------------------------------------------------------------------------------------------------

test('d1. a provider with no data that the plan does not name is hidden everywhere', async ($, on) => {
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows.some(r => r.startsWith('extra-provider'))).toBe(false)
  const pacing = w.prompts[0].context.find(c => c.startsWith('Pacing:'))!
  expect(pacing).not.toContain('extra-provider')
  expect(pacing).not.toContain('No quota data')
  expect(rows.join('\n')).not.toMatch(/No quota data/i)
  await ui.unmount()
})

test('d2. the same provider is relevant when a waiting row names it only in its reason', async ($, on) => {
  // Real producer shape: WAIT_FOR_AVAILABLE_PROVIDER, provider null, the provider named only in the reason.
  const w = world(on, { pacing: pacingOf(), routes: routesOf([
    row('Architect', { cell: design, seatKind: 'lead' }),
    row('Builder', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', why: 'extra-provider confirmed exhausted by the Router', cell: build }),
  ]), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toContain('extra-provider: data unavailable')
  expect(rows).toContain('  Builder | not assigned | waiting: extra-provider confirmed exhausted by the Router')
  expect(w.prompts[0].context.find(c => c.startsWith('Pacing:'))).toContain(' | No quota data: extra-provider; next writer team-builder.')
  legible(rows)
  promptLegible(w.prompts[0].context)
  await ui.unmount()
})

// ---- e. stale snapshot, no observation time ---------------------------------------------------------------------------------------

test('e1. a stale snapshot says STALE and its age; the age grows with the clock without a new prompt', async ($, on) => {
  const observed = '2026-11-10T11:00:00Z'
  const w = world(on, { pacing: pacingOf({ stale: true, quotaObservedAt: observed }), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  expect((await rowsOf(ui))[0]).toBe(`Data: ${resetText(observed, NOW)}, 3h 5m old - STALE snapshot`)
  const before = w.calls.length
  await w.clock.advance(2 * 24 * 60 * MIN)
  const aged = await freshRows($)
  expect(aged[0]).toMatch(/^Data: .+, 2d 3h old - STALE snapshot$/)
  expect(w.calls.length).toBe(before)
  legible(aged)
  await ui.unmount()
})

test('e2. a snapshot with no observation time says No information, never a made-up age', async ($, on) => {
  // Real shape for a project with no observed quota: quotaObservedAt null while generatedAt is the response time.
  const w = world(on, { pacing: pacingOf({ quotaObservedAt: null }), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows[0]).toBe('Data: No information')
  expect(rows.join('\n')).not.toMatch(/old/)
  legible(rows)
  promptLegible(w.prompts[0].context)
  await ui.unmount()
})

// ---- f. verdicts ------------------------------------------------------------------------------------------------------------------

test('f. verdicts: 73 pending, one, zero, and the command failing', async ($, on) => {
  const pending = (n: number) => Array.from({ length: n }, (_, i) => ({ agent: `team-agent-${i}`, role: 'Builder' }))
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: pending(73) })
  await start($)
  const ui = await $.ui.mount(pane)
  const verdictRow = async () => (await rowsOf(ui)).filter(r => r.startsWith('Verdicts:'))
  const reminder = (n: number) => `Kairo: ${n} delegated ${n === 1 ? 'result waits' : 'results wait'} for a verdict; after verifying, run kairo team verdict --agent NAME --result pass or fail.`

  await $.prompt.submit({ text: 'many' })
  expect(await verdictRow()).toEqual(['Verdicts: 73 pending (list: kairo team verdict --pending)'])
  expect(w.prompts[0].context).toContain(reminder(73))
  expect(w.prompts[0].context.join('\n')).not.toContain('team-agent')
  expect(w.prompts[0].context.join('\n').length).toBeLessThan(1200)

  w.sources.verdict = pending(1)
  await $.prompt.submit({ text: 'one' })
  expect(await verdictRow()).toEqual(['Verdicts: 1 pending (list: kairo team verdict --pending)'])
  expect(w.prompts[1].context).toContain(reminder(1))

  w.sources.verdict = []
  await $.prompt.submit({ text: 'zero' })
  expect(await verdictRow()).toEqual(['Verdicts: 0 pending'])
  expect(w.prompts[2].context.some(c => c.startsWith('Kairo:'))).toBe(false)

  w.sources.verdict = 'fail'
  await $.prompt.submit({ text: 'failing' })
  expect(await verdictRow()).toEqual(['Verdicts: unavailable'])
  expect(w.prompts[3].context.some(c => c.startsWith('Kairo:'))).toBe(false)
  expect(w.prompts[3].text).toBe('failing')

  w.sources.verdict = { decision: 'ERROR', message: 'not a list' }
  await $.prompt.submit({ text: 'not a list' })
  expect(await verdictRow()).toEqual(['Verdicts: unavailable'])

  const verdictCall = w.calls.find(c => c.command === 'verdict')!
  expect(verdictCall.argv).toBe('team verdict --pending --json --cwd /project')
  legible(await rowsOf(ui))
  for (const p of w.prompts) promptLegible(p.context)
  await ui.unmount()
})

// ---- g. new project, no team ------------------------------------------------------------------------------------------------------

test('g. new project: no plan, onboarding ask on the first prompt only', async ($, on) => {
  // Real shapes of a freshly initialized Git repository: pacing has no observed quota, routes gives rows [] and status none.
  const w = world(on, { pacing: pacingOf({ quotaObservedAt: null }), routes: NO_TEAM_ROUTES, verdict: [], onboarding: { ok: true, state: 'no_team', ask: NO_TEAM_ASK } })
  await start($)
  await $.prompt.submit({ text: 'first' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toEqual([
    'Data: No information',
    `claude: 5h 80% remaining (resets ${resetText('2026-11-11T12:00:00Z', RESPONDED)}), week 60% remaining (resets ${resetText('2026-11-17T12:00:00Z', RESPONDED)})`,
    `codex: 5h 30% remaining (resets ${resetText('2026-11-11T14:00:00Z', RESPONDED)})`,
    'extra-provider: data unavailable',
    'Plan not configured (check: kairo team onboarding --json)', 'Running: none', 'Verdicts: 0 pending',
  ])
  expect(w.prompts[0].context[0]).toBe(NO_TEAM_ASK)
  expect(w.prompts[0].context.find(c => c.startsWith('Pacing:'))).toContain('No quota data: extra-provider')
  expect(w.calls.filter(c => c.command === 'onboarding')).toHaveLength(1)
  await $.prompt.submit({ text: 'second' })
  expect(w.prompts[1].context[0]).toBe(PLAN_REMINDER)
  expect(w.prompts[1].context).not.toContain(NO_TEAM_ASK)
  expect(w.calls.filter(c => c.command === 'onboarding')).toHaveLength(1)
  expect(w.calls.find(c => c.command === 'onboarding')!.argv).toBe('team onboarding --json --record-ask --cwd /project')
  legible(rows)
  for (const p of w.prompts) promptLegible(p.context)
  await ui.unmount()
})

// ---- h. not a Git repository ------------------------------------------------------------------------------------------------------

test('h. a directory that is not a Git repository: unavailable rows and the Git question on the first prompt', async ($, on) => {
  // Real replies: pacing exits 1 with a message, routes exits 1 with ok false, verdict exits 1 with decision ERROR, onboarding says not_git.
  const w = world(on, {
    pacing: 'fail', routes: 'fail', verdict: 'fail',
    onboarding: { ok: true, state: 'not_git', ask: NOT_GIT_ASK },
  })
  await start($, '/not-a-repo')
  await $.prompt.submit({ text: 'first' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toEqual(['Quota: unavailable', 'Routing information unavailable', 'Running: none', 'Verdicts: unavailable'])
  expect(w.prompts[0].context).toEqual([NOT_GIT_ASK])
  expect(w.prompts[0].text).toBe('first')
  await $.prompt.submit({ text: 'second' })
  expect(w.prompts[1].context).toEqual([PLAN_REMINDER])
  legible(rows)
  await ui.unmount()
})

// ---- i. Kairo missing or disabled -------------------------------------------------------------------------------------------------

for (const mode of ['missing', 'timeout', 'throw'] as const) {
  test(`i. Kairo ${mode}: the prompt goes through, the pane shows unavailable rows without throwing`, async ($, on) => {
    const w = world(on, { pacing: mode, routes: mode, verdict: mode, onboarding: mode, 'prompt-context': mode })
    await start($)
    await $.prompt.submit({ text: 'hello' })
    const ui = await $.ui.mount(pane)
    const rows = await rowsOf(ui)
    expect(rows).toEqual(['Quota: unavailable', 'Routing information unavailable', 'Running: none', 'Verdicts: unavailable'])
    // The only thing the handler adds by design when nothing is available is the standard planning reminder.
    expect(w.prompts).toEqual([{ text: 'hello', context: [PLAN_REMINDER] }])
    expect(w.calls.map(c => c.command)).toEqual(['hydrate', ...PER_PROMPT, 'onboarding'])
    legible(rows)
    promptLegible(w.prompts[0].context)
    await ui.unmount()
  })
}

// ---- j. no active contract --------------------------------------------------------------------------------------------------------

test('j. the pane and the prompt do not read contract state: a team with no active contract renders like a healthy team', async ($, on) => {
  // The sources of the pane (pacing, routes, verdict, onboarding) carry no contract field, and a prompt submit asks nothing about the
  // contract: the contract is read only by the launch path (`route --launch-protocol`, `admission`, `check-agent`). So "no active
  // contract" is not distinguishable from g in the pane: g is "no team" (routes status none, rows empty); a team without an active contract
  // renders exactly like scenario a. This test pins that: a contract_inactive answer is available to any such call and none is made.
  // L13 item 2: the prompt does make the plan's native-target route checks (PLAN_ROUTE_CHECKS), never with --launch-protocol; the envelope
  // they read is not ROUTED, so no check-agent follows.
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: [], route: { schema: 'kairo.launch-envelope/v1', state: 'contract_inactive' }, admission: { status: 'inactive' }, 'check-agent': { allowed: true } } as any)
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  expect(w.calls.map(c => c.command)).toEqual(['hydrate', ...PER_PROMPT, 'route', 'route', 'route', 'route', 'route'])
  expect(w.calls.slice(1 + PER_PROMPT.length)).toEqual(PLAN_ROUTE_CHECKS)
  const rows = await rowsOf(ui)
  expect(rows).toContain('  Builder | Model Beta (codex) | routed')
  expect(rows).not.toContain('Routing information unavailable')
  await ui.unmount()
})

// ---- k. older-shaped stored state -------------------------------------------------------------------------------------------------

test('k. a state stored by an earlier version does not break rendering', () => {
  const format = (iso: string) => `T(${iso})`
  // pane-1 had no quotaMeta: no data line, the rest renders.
  const older = { quota: ['claude: 5h 80% remaining'], plan: ['Master Orchestrator (session model)'], running: [], verdicts: 'Verdicts: 0 pending' } as any
  expect(paneRows(older, NOW, format)).toEqual(['claude: 5h 80% remaining', 'Master Orchestrator (session model)', 'Running: none', 'Verdicts: 0 pending'])
  // A quotaMeta of the wrong type shows No information, never a throw or a made-up age.
  for (const at of [123, {}, [], true, '', 'garbage']) {
    const rows = paneRows({ ...older, quotaMeta: { at, stale: false } } as any, NOW, format)
    expect(rows[0]).toBe('Data: No information')
  }
  // Null verdicts (a state from session start) show unavailable; an empty state shows every unavailable row.
  expect(paneRows({ quota: [], quotaMeta: null, plan: [], running: [], verdicts: null }, NOW, format))
    .toEqual(['Quota: unavailable', 'Routing information unavailable', 'Running: none', 'Verdicts: unavailable'])
  // Extra fields from a newer or older version are ignored.
  expect(() => paneRows({ ...older, legacyField: 1 } as any, NOW, format)).not.toThrow()
  // The tag changed with quotaMeta, so the host declines an older stored state instead of passing it here.
  expect(PANE_SHAPE).toBe('pane-2')
})

// ---- cost -------------------------------------------------------------------------------------------------------------------------

test('cost: rendering the pane makes no process call and no model call; a prompt makes the same calls as before M17', async ($, on) => {
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: [], onboarding: { ok: true, state: 'active' } })
  await start($)
  expect(w.calls).toEqual([])
  await $.prompt.submit({ text: 'hello' })
  // The set before M17 (ef4e28508) is the same: M17 changed no process.run or spawn site (git diff ef4e28508..HEAD on register.ts).
  // L13 item 2: since 7aefbedbb (MA54) readPlan adds one route check per ROUTED role; the count is pinned so any increase fails.
  // The first prompt after a session start also hydrates the Host Context Brief (host continuity); no later prompt does once it succeeds or is empty.
  expect(w.calls).toEqual([
    { command: 'hydrate', argv: 'context hydrate --host claude-code --cwd /project', timeoutMs: 2000 },
    { command: 'verdict', argv: 'team verdict --pending --json --cwd /project', timeoutMs: 2000 },
    { command: 'pacing', argv: 'team pacing --json --no-wait --cwd /project', timeoutMs: 2000 },
    { command: 'prompt-context', argv: 'team prompt-context --cwd /project', timeoutMs: 2000 },
    { command: 'routes', argv: 'team routes --json --cwd /project', timeoutMs: 2000 },
    ...PLAN_ROUTE_CHECKS,
  ])
  // 9 before host continuity plus the one first-prompt hydrate call.
  expect(w.calls).toHaveLength(10)
  const afterPrompt = w.calls.length
  const ui = await $.ui.mount(pane)
  await rowsOf(ui)
  await w.clock.advance(60 * MIN)
  await rowsOf(ui)
  await ui.unmount()
  const again = await $.ui.mount(pane)
  await rowsOf(again)
  await again.unmount()
  expect(w.calls.length).toBe(afterPrompt)
  expect(w.models).toEqual([])
  // The first prompt of a session adds the onboarding read only when there is no plan (scenario g, i).
})

// ---- MA14 "roles multiplied by history": the other sources ------------------------------------------------------------------------

test('roles: the session notice is shown once per plan, not once per prompt; a changed plan shows one new notice', async ($, on) => {
  const notices: string[] = []
  on('session.append', { door: 'note' }, async (_: unknown, e: any, next: any) => { notices.push(e.message.content[0].text); return next(e) })
  const w = world(on, { pacing: pacingOf(), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'one' })
  await $.prompt.submit({ text: 'two' })
  expect(notices).toHaveLength(1)
  expect(notices[0].match(/Architect \|/g)).toHaveLength(1)
  w.sources.routes = { ...team(), fingerprint: 'fp-changed', rows: team().rows.slice(0, 2) }
  await $.prompt.submit({ text: 'three' })
  expect(notices).toHaveLength(2)
  expect(notices[1].match(/Builder \|/g)).toHaveLength(1)
})

test('roles: the running list holds one entry per live launch and none after it ends, never history', async ($, on) => {
  let live = 0, release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  let bothStarted!: () => void
  const both = new Promise<void>(resolve => { bothStarted = resolve })
  on('process.run', (_: unknown, e: any) => {
    const argv = e.argv as string[]
    if (argv[2] === 'route' && argv.includes('--launch-protocol')) {
      const facts = JSON.parse(argv[argv.indexOf('--launch-facts') + 1] ?? '{}')
      return reply({ schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', protocolVersion: 'kairo.launch-directive/v1', detail: 'disabled', sessionId: facts.sessionId ?? null, attemptId: facts.attemptId ?? null })
    }
    return reply(argv[2] === 'route' ? { decision: 'ROUTED', role: 'Builder', provider: 'claude', targetAgent: 'team-builder', targetModel: 'sonnet', containment: null } : argv[2] === 'check-agent' ? { allowed: true } : argv[2] === 'detect-exhaustion' ? null : [])
  })
  on('tool.call', async () => { if (++live === 2) bothStarted(); await wait; return { result: {} } })
  const ui = await $.ui.mount(pane)
  const launch = () => $.tool.call({ tool: 'Agent', subagent_type: 'team-builder', description: 'build', prompt: 'build' })
  const first = launch(), second = launch()
  await both
  const running = (await rowsOf(ui)).filter(r => /^Builder — /.test(r))
  // Two concurrent launches of one role are two executions, listed as such: a launch that ended is gone, so nothing accumulates.
  expect(running).toEqual(['Builder — sonnet · claude', 'Builder — sonnet · claude'])
  release()
  await Promise.all([first, second])
  expect((await rowsOf(ui)).filter(r => /^Builder — /.test(r))).toEqual([])
  expect(await rowsOf(ui)).toContain('Running: none')
  const third = await launch()
  expect(third).toBeDefined()
  expect((await rowsOf(ui)).filter(r => /^Builder — /.test(r))).toEqual([])
  await ui.unmount()
})

test('legibility: a missing observation never puts the word unknown into a pane row', async ($, on) => {
  // No reset time and no next writer: the pane says Reset time unavailable and never the word unknown.
  const providers = { claude: { tier: 'HEALTHY', windows: [win('5h', 80, null)], expectedDeadTimeMs: null }, codex: { tier: null, windows: [], expectedDeadTimeMs: null } }
  world(on, { pacing: pacingOf({ nextWriter: null }, providers), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toContain('claude: 5h 80% remaining (Reset time unavailable)')
  expect(rows).toContain('codex: data unavailable')
  legible(rows)
  await ui.unmount()
})

// ---- M17 final adjustment: plan state and unknown data (OD-MVP-M17 FINAL_ACCEPTANCE_SCOPE) -------------------------------------------

const NOT_CONFIGURED = 'Plan not configured'
const NO_ELIGIBLE = 'No eligible routes'
const UNAVAILABLE = 'Routing information unavailable'
const DIAGNOSTIC = 'kairo team onboarding --json'
const planRowsOf = (rows: string[]) => rows.filter(r => !/^(Data:|claude:|codex:|extra-provider:|Running|Verdicts|Quota:)/.test(r) && !/^Builder — /.test(r))

test('final 1a. routes status none with no rows: Plan not configured, with the diagnostic command in the pane only', async ($, on) => {
  const w = world(on, { pacing: pacingOf(), routes: NO_TEAM_ROUTES, verdict: [], onboarding: { ok: true, state: 'no_team', ask: NO_TEAM_ASK } })
  await start($)
  await $.prompt.submit({ text: 'first' })
  await $.prompt.submit({ text: 'second' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(planRowsOf(rows)).toEqual([`${NOT_CONFIGURED} (check: ${DIAGNOSTIC})`])
  expect(rows.join('\n')).not.toContain('Plan: unavailable')
  // Rule 2: the command is a pane fact; no per-prompt context line carries it or the new literal.
  for (const p of w.prompts) {
    expect(p.context.join('\n')).not.toContain(DIAGNOSTIC)
    expect(p.context.join('\n')).not.toContain(NOT_CONFIGURED)
  }
  expect(w.prompts[0].context[0]).toBe(NO_TEAM_ASK)
  expect(w.prompts[1].context[0]).toBe(PLAN_REMINDER)
  await ui.unmount()
})

test('final 1b. a plan whose rows are all not routed: the table keeps each reason and one No eligible routes row follows', async ($, on) => {
  const blocked = routesOf([
    row('Builder', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', why: 'opencode-go confirmed exhausted by the Router' }),
    row('Tester', { provider: null, modelId: null, displayName: null, decision: 'NO_PROVIDER_AVAILABLE', why: 'No provider can run Tester.' }),
    row('Reviewer', { decision: 'STALE', why: 'Quota snapshot is stale.' }),
  ])
  const w = world(on, { pacing: pacingOf(), routes: blocked, verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  const plan = planRowsOf(rows)
  expect(plan).toEqual([
    'Master Orchestrator (session model)', 'Team tree | Model (provider) | Now', 'Other',
    '  Builder | not assigned | waiting: opencode-go confirmed exhausted by the Router',
    '  Tester | not assigned | no_provider_available',
    '  Reviewer | Model Alpha (claude) | stale',
    NO_ELIGIBLE,
  ])
  // The per-prompt table is unchanged: no summary row, no command.
  const table = w.prompts[0].context.join('\n')
  expect(table).not.toContain(NO_ELIGIBLE)
  expect(table).not.toContain(DIAGNOSTIC)
  legible(rows)
  await ui.unmount()
})

test('final 1b2. a plan with at least one routed row never shows No eligible routes', async ($, on) => {
  world(on, { pacing: pacingOf(), routes: routesOf([row('Builder'), row('Tester', { decision: 'WAIT', why: 'busy' })]), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  expect((await rowsOf(ui)).join('\n')).not.toContain(NO_ELIGIBLE)
  await ui.unmount()
})

for (const [name, routes] of [
  ['the routes command fails', 'fail'],
  ['the routes command times out', 'timeout'],
  ['the routes command is missing', 'missing'],
  ['the routes output is not JSON', 'not-json'],
  ['the answer fits neither case (status none but rows present)', { ...NO_TEAM_ROUTES, rows: [row('Builder')] }],
  ['the answer fits neither case (no rows and a status that is not none)', { ...NO_TEAM_ROUTES, status: 'active' }],
  ['the answer fits neither case (an object with no rows field)', { status: 'none' }],
] as const) test(`final 1c. ${name}: Routing information unavailable, no cause, no command`, async ($, on) => {
  const w = world(on, { pacing: pacingOf(), routes, verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(planRowsOf(rows)).toEqual([UNAVAILABLE])
  expect(rows.join('\n')).not.toMatch(/Plan: unavailable|not configured|team onboarding/)
  expect(w.prompts[0].text).toBe('hello')
  await ui.unmount()
})

test('final 1d. not a repository: routes exits 1, which is the same evidence as any failure, so the pane says Routing information unavailable', async ($, on) => {
  // Real replies (scenario h): routes exits 1 with ok false. Only the first-prompt onboarding says not_git, and it feeds the model, not the pane.
  world(on, { pacing: 'fail', routes: 'fail', verdict: 'fail', onboarding: { ok: true, state: 'not_git', ask: NOT_GIT_ASK } })
  await start($, '/not-a-repo')
  await $.prompt.submit({ text: 'first' })
  const ui = await $.ui.mount(pane)
  expect(planRowsOf(await rowsOf(ui))).toEqual([UNAVAILABLE])
  await ui.unmount()
})

test('g2. new project with the official default team: the default_team ask on the first prompt only, the pane still says Plan not configured', async ($, on) => {
  // The default team is not an approved plan: routes still answers status none, so the pane shows no team and no plan.
  const w = world(on, { pacing: pacingOf({ quotaObservedAt: null }), routes: NO_TEAM_ROUTES, verdict: [], onboarding: { ok: true, state: 'default_team', ask: DEFAULT_TEAM_ASK, defaultTeam: { ok: true, recommendedSeats: 2, provisionalSeats: 0, launchableSeats: 1, provisionalOnly: false, authorized: false, git: true } } })
  await start($)
  await $.prompt.submit({ text: 'first' })
  const ui = await $.ui.mount(pane)
  expect(planRowsOf(await rowsOf(ui))).toEqual([`Plan not configured (check: kairo team onboarding --json)`])
  expect(w.prompts[0].context[0]).toBe(DEFAULT_TEAM_ASK)
  await $.prompt.submit({ text: 'second' })
  expect(w.prompts[1].context[0]).toBe(PLAN_REMINDER)
  expect(w.prompts[1].context).not.toContain(DEFAULT_TEAM_ASK)
  expect(w.calls.filter(c => c.command === 'onboarding')).toHaveLength(1)
  await ui.unmount()
})

for (const [name, routes, expected] of [['a healthy team', 'team', false], ['the routes command failing', 'fail', false], ['no team', NO_TEAM_ROUTES, true]] as const) {
  test(`final 2. the diagnostic command is printed only for a plan that is not configured: ${name}`, async ($, on) => {
    // `kairo team onboarding [--json] [--cwd DIR]` is in the CLI help (docs/cli-reference.md) and reports the team state (no_team, suggested, stale).
    world(on, { pacing: pacingOf(), routes: routes === 'team' ? team() : routes, verdict: [] })
    await start($)
    await $.prompt.submit({ text: 'hello' })
    const ui = await $.ui.mount(pane)
    expect((await rowsOf(ui)).join('\n').includes(DIAGNOSTIC)).toBe(expected)
    await ui.unmount()
  })
}

test('final 3a. no valid next writer: the Pacing line says No writer selected; with a writer the text is unchanged', async ($, on) => {
  const none = world(on, { pacing: pacingOf({ nextWriter: null }), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const line = none.prompts[0].context.find(c => c.startsWith('Pacing:'))!
  expect(line).toMatch(/; No writer selected\.$/)
  expect(line).not.toMatch(/next writer|unknown/i)
})

test('final 3a2. with a valid next writer the Pacing line text is unchanged', async ($, on) => {
  const w = world(on, { pacing: pacingOf({ nextWriter: 'team-builder-codex' }), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  expect(w.prompts[0].context.find(c => c.startsWith('Pacing:'))).toMatch(/; next writer team-builder-codex\.$/)
})

test('final 3b. a window with no reset time says Reset time unavailable in the pane and in the Pacing line', async ($, on) => {
  const providers = { claude: { tier: 'HEALTHY', windows: [win('5h', 80, null), win('weekly', 60, '2026-11-17T12:00:00Z')], expectedDeadTimeMs: null }, codex: { tier: null, windows: [], expectedDeadTimeMs: null } }
  const w = world(on, { pacing: pacingOf({}, providers), routes: team(), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toContain(`claude: 5h 80% remaining (Reset time unavailable), week 60% remaining (resets ${resetText('2026-11-17T12:00:00Z', RESPONDED)})`)
  const line = w.prompts[0].context.find(c => c.startsWith('Pacing:'))!
  expect(line).toContain(`claude: 5h 80% left (Reset time unavailable), week 60% left (resets ${resetText('2026-11-17T12:00:00Z', RESPONDED)})`)
  expect(line).not.toMatch(/resets unknown/)
  legible(rows)
  await ui.unmount()
})

test('final 3c. a provider with no data says its data is unavailable, never that it is exhausted; a confirmed block keeps its reason', async ($, on) => {
  const providers = { claude: { tier: 'HEALTHY', windows: [win('5h', 80, '2026-11-11T12:00:00Z')], expectedDeadTimeMs: null }, codex: { tier: null, windows: [], expectedDeadTimeMs: null } }
  const w = world(on, { pacing: pacingOf({ nextWriter: null }, providers), routes: routesOf([row('Builder', { provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', why: 'codex confirmed exhausted by the Router' })]), verdict: [] })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  const rows = await rowsOf(ui)
  expect(rows).toContain('codex: data unavailable')
  expect(rows.filter(r => r.startsWith('codex:')).join('')).not.toMatch(/exhaust|0%|empty/i)
  const line = w.prompts[0].context.find(c => c.startsWith('Pacing:'))!
  expect(line).toContain('No quota data: codex')
  expect(line).not.toMatch(/exhaust|codex: .*0%/i)
  // The confirmed reason, from the producer, is kept exactly.
  expect(rows).toContain('  Builder | not assigned | waiting: codex confirmed exhausted by the Router')
  await ui.unmount()
})
