import { expect, mock, test } from 'claude-code/testing'
import { PANE_SHAPE, paneRows } from './pane'

const pane = { plugin: 'kairo-router', component: 'Pane', requestId: 'kairo', surface: 'desktop', props: { title: 'Kairo', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const

test('pane renders unavailable sources without blocking the prompt', async ($, on) => {
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', timedOut: false } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  expect((await ui.find({ type: 'Text', text: /Quota: unavailable/ }))?.text).toContain('unavailable')
  expect((await ui.find({ type: 'Text', text: /Routing information unavailable/ }))?.text).toBe('Routing information unavailable')
  expect((await ui.find({ type: 'Text', text: /Verdicts: unavailable/ }))?.text).toContain('unavailable')
  await ui.unmount()
})

test('pane displays quota, plan, running work and pending verdicts', async ($, on) => {
  on('process.run', (_, e) => {
    const cmd = (e.argv as string[])[2]
    const value = cmd === 'pacing' ? { ok: true, stale: true, generatedAt: '2026-01-01T00:00:00Z', preferredProvider: null, nextWriter: null, providers: { claude: { tier: 'HEALTHY', expectedDeadTimeMs: null, windows: [{ name: 'week', remainingPercent: 75, resetsAt: '2026-01-02T00:00:00Z' }] }, codex: { tier: null, expectedDeadTimeMs: null, windows: [] } } } : cmd === 'routes' ? { fingerprint: 'a', rows: [{ role: 'Builder', provider: 'codex', modelId: 'gpt-a', displayName: 'GPT A', decision: 'ROUTED' }] } : cmd === 'verdict' ? [{ agent: 'team-builder' }] : {}
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'hello' })
  const ui = await $.ui.mount(pane)
  expect((await ui.find({ type: 'Text', text: /claude.*75%.*remaining/i }))?.text).toContain('resets')
  expect((await ui.find({ type: 'Text', text: /STALE/ }))?.text).toContain('STALE')
  expect((await ui.find({ type: 'Text', text: /Builder.*GPT A.*codex/ }))?.text).toContain('Builder')
  expect((await ui.find({ type: 'Text', text: /Running: none/ }))?.text).toContain('none')
  expect((await ui.find({ type: 'Text', text: /Verdicts: 1 pending/ }))?.text).toContain('kairo team verdict --pending')
  await ui.unmount()
})

test('pane refreshes when a delegation finishes', async ($, on) => {
  let release!: () => void
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const wait = new Promise<void>(resolve => { release = resolve })
  on('process.run', (_, e) => {
    const command = (e.argv as string[])[2]
    // S122: the hook negotiates first; this world's core has no active contract (valid contract_inactive, bound to the attempt).
    if (command === 'route' && (e.argv as string[]).includes('--launch-protocol')) {
      const argv = e.argv as string[], facts = JSON.parse(argv[argv.indexOf('--launch-facts') + 1] ?? '{}')
      return { value: { exitCode: 0, stdout: JSON.stringify({ schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', protocolVersion: 'kairo.launch-directive/v1', detail: 'disabled', sessionId: facts.sessionId ?? null, attemptId: facts.attemptId ?? null }), stderr: '', timedOut: false } }
    }
    const value = command === 'check-agent' ? { allowed: true } : command === 'route'
      ? { decision: 'ROUTED', role: 'Builder', provider: 'claude', targetAgent: 'team-builder', targetModel: 'sonnet', containment: null }
      : command === 'detect-exhaustion' ? null : []
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false } }
  })
  on('tool.call', async () => { started(); await wait; return { result: {} } })
  const ui = await $.ui.mount(pane)
  const work = $.tool.call({ tool: 'Agent', subagent_type: 'team-builder', description: 'build', prompt: 'build' })
  await running
  expect((await ui.find({ type: 'Text', text: /Builder.*sonnet.*claude/ }))?.text).toContain('Builder')
  release()
  await work
  expect((await ui.find({ type: 'Text', text: /Running: none/ }))?.text).toContain('none')
  await ui.unmount()
})

test('a source that fails after a successful refresh becomes unavailable', async ($, on) => {
  let failed = false
  on('process.run', (_, e) => {
    const command = (e.argv as string[])[2]
    if (failed && command === 'verdict') return { value: { exitCode: 1, stdout: '', stderr: 'unavailable', timedOut: false } }
    return { value: { exitCode: 0, stdout: JSON.stringify(command === 'verdict' ? [{ agent: 'team-builder' }] : {}), stderr: '', timedOut: false } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: 'first' })
  const ui = await $.ui.mount(pane)
  expect((await ui.find({ type: 'Text', text: /Verdicts: 1 pending/ }))?.text).toContain('kairo team verdict --pending')
  failed = true
  await $.prompt.submit({ text: 'second' })
  expect((await ui.find({ type: 'Text', text: /Verdicts: unavailable/ }))?.text).toContain('unavailable')
  await ui.unmount()
})

test('M17 rule 4: the pane shows the pending count and the detail command, never the agent names', async ($, on) => {
  let pending: unknown[] = Array.from({ length: 73 }, (_, i) => ({ agent: `team-agent-${i}` }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: JSON.stringify((e.argv as string[])[2] === 'verdict' ? pending : {}), stderr: '', timedOut: false } }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: 'many' })
  const ui = await $.ui.mount(pane)
  const many = (await ui.find({ type: 'Text', text: /Verdicts:/ }))?.text as string
  expect(many).toBe('Verdicts: 73 pending (list: kairo team verdict --pending)')
  expect(many).not.toContain('team-agent')
  pending = []
  await $.prompt.submit({ text: 'none' })
  expect((await ui.find({ type: 'Text', text: /Verdicts:/ }))?.text).toBe('Verdicts: 0 pending')
  await ui.unmount()
})

// M17 increment 2 (operational information). Fixed clock and fixed generation times: nothing here reads the machine clock or time zone.
// quotaObservedAt is when the quota in use was observed (the age shown); generatedAt is the time of the response, always later.
const GENERATED = '2026-11-10T12:00:00Z'
const RESPONDED = '2026-11-10T14:05:00Z'
// The same formatter the product uses, so no assertion depends on the machine time zone.
const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const GENERATED_MS = Date.parse(GENERATED)
const win = (name: string, remainingPercent: number, resetsAt: string | null) => ({ name, remainingPercent, resetsAt })
const pacingBase = (extra: Record<string, unknown> = {}) => ({ ok: true, stale: false, generatedAt: RESPONDED, quotaObservedAt: GENERATED, preferredProvider: null, nextWriter: null, providers: {
  claude: { tier: 'HEALTHY', expectedDeadTimeMs: null, windows: [win('5h', 80, '2026-11-11T12:00:00Z'), win('week', 60, '2026-11-17T12:00:00Z')] },
  codex: { tier: 'WATCH', expectedDeadTimeMs: null, windows: [win('5h', 30, '2026-11-11T14:00:00Z')] },
  'opencode-go': { tier: null, expectedDeadTimeMs: null, windows: [] },
}, ...extra })
const planRow = (provider: string | null, extra: Record<string, unknown> = {}) => ({ role: 'Builder', provider, modelId: 'm', displayName: 'M', decision: 'ROUTED', ...extra })
type Source = unknown | 'fail'
function opsWorld(on: any, sources: { pacing?: Source, routes?: Source }, nowMs = GENERATED_MS + 125 * 60_000, prompts?: Array<{ context?: readonly string[] }>) {
  const clock = mock.clock(on, { now: nowMs })
  const out = (value: Source) => value === 'fail' || value === undefined ? { value: { exitCode: 1, stdout: '', stderr: '', timedOut: false } } : { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false } }
  on('process.run', (_: unknown, e: { argv: unknown }) => {
    const cmd = (e.argv as string[])[2]
    return out(cmd === 'pacing' ? sources.pacing : cmd === 'routes' ? sources.routes : cmd === 'verdict' ? [] : undefined)
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: unknown, e: { text: string }) => { prompts?.push({ ...e } as never); return { text: e.text } })
  return clock
}
const lines = async (ui: any) => (await ui.findAll({ type: 'Text' })).map((r: { text: string }) => r.text) as string[]
async function submit($: any) {
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'hello' })
}

test('M17 inc2 rule 1: every quota percentage in the pane says it is what remains', async ($, on) => {
  opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const quota = (await lines(ui)).filter(text => /\d+%/.test(text) && /^(claude|codex)/.test(text))
  expect(quota).toHaveLength(2)
  for (const text of quota) expect(text.match(/\d+%/g)!.length).toBe(text.match(/\d+% remaining/g)!.length)
  await ui.unmount()
})

test('M17 inc2 rule 2: reset times use the short local form; a window without one says Reset time unavailable', async ($, on) => {
  const pacing = pacingBase({ providers: { ...pacingBase().providers, codex: { tier: 'WATCH', expectedDeadTimeMs: null, windows: [win('5h', 30, null), win('week', 40, '2026-11-17T12:00:00Z')] } } })
  opsWorld(on, { pacing, routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = await lines(ui)
  expect(all).toContain(`claude: 5h 80% remaining (resets ${shortDate('2026-11-11T12:00:00Z')}), week 60% remaining (resets ${shortDate('2026-11-17T12:00:00Z')})`)
  expect(all).toContain(`codex: 5h 30% remaining (Reset time unavailable), week 40% remaining (resets ${shortDate('2026-11-17T12:00:00Z')})`)
  expect(all.join('\n')).not.toMatch(/2026-11|T12:00|unknown/)
  await ui.unmount()
})

test('M17 inc2 rule 3: data time and an age that keeps growing between prompts', async ($, on) => {
  const clock = opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const render = async () => JSON.stringify(await $.ui.render({ component: 'Pane', requestId: 'kairo', surface: 'desktop', props: pane.props }))
  // Local time text depends on the machine zone; the age does not.
  expect(await render()).toMatch(/"Data: (\d{1,2}:\d{2} [ap]m|[A-Z][a-z]{2} \d{1,2}), 2h 5m old"/)
  // No new prompt and no new source call: the age comes from the stored time and the clock at render.
  await clock.advance(55 * 60_000)
  expect(await render()).toMatch(/, 3h old"/)
  await clock.advance(22 * 3_600_000)
  expect(await render()).toMatch(/, 1d 1h old"/)
})
for (const [name, extra, expected] of [
  ['stale', { stale: true }, /^Data: .+, 2h 5m old - STALE snapshot$/],
  ['missing', { quotaObservedAt: undefined }, /^Data: No information$/],
  ['invalid', { quotaObservedAt: 'not-a-date' }, /^Data: No information$/],
  ['missing and stale', { quotaObservedAt: undefined, stale: true }, /^Data: No information - STALE snapshot$/],
  ['null observation', { quotaObservedAt: null }, /^Data: No information$/],
  ['observation in the future (clock skew)', { quotaObservedAt: '2026-11-10T20:00:00Z' }, /^Data: .+, under 1m old$/],
  ['a very large age', { quotaObservedAt: '2020-01-01T00:00:00Z' }, /^Data: .+, \d{4}d( \d+h)? old$/],
] as const) test(`M17 inc2 rule 3 case: ${name} snapshot`, async ($, on) => {
  opsWorld(on, { pacing: pacingBase(extra), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = await lines(ui)
  expect(all.find(text => text.startsWith('Data:'))).toMatch(expected)
  expect(all.join('\n')).not.toMatch(/NaN|Invalid|undefined/)
  await ui.unmount()
})

test('M17 inc2 rule 4: a provider with no data is hidden when irrelevant and kept, saying so, when relevant', async ($, on) => {
  opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const hidden = await $.ui.mount(pane)
  expect((await lines(hidden)).join('\n')).not.toContain('opencode-go')
  await hidden.unmount()
})
test('M17 inc2 rule 4: a plan row that routes a role on the provider keeps it visible as unavailable', async ($, on) => {
  opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex'), planRow('opencode-go', { decision: 'WAIT', why: 'quota reset' })] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect(await lines(ui)).toContain('opencode-go: data unavailable')
  await ui.unmount()
})
test('M17 inc2 rule 4: the preferred provider and the next writer keep a provider visible', async ($, on) => {
  opsWorld(on, { pacing: pacingBase({ preferredProvider: 'codex', nextWriter: 'team-builder-codex', providers: { ...pacingBase().providers, 'opencode-zen': { tier: null, expectedDeadTimeMs: null, windows: [] } } }), routes: { fingerprint: 'f', rows: [planRow('claude')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = (await lines(ui)).join('\n')
  expect(all).not.toContain('opencode-go')
  expect(all).not.toContain('opencode-zen')
  await ui.unmount()
})
test('M17 inc2 rule 4: the preferred provider with no data stays visible', async ($, on) => {
  const providers = { ...pacingBase().providers, claude: { tier: null, expectedDeadTimeMs: null, windows: [] } }
  opsWorld(on, { pacing: pacingBase({ providers, preferredProvider: 'claude', nextWriter: 'team-builder' }), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect(await lines(ui)).toContain('claude: data unavailable')
  await ui.unmount()
})

test('M17 inc2 rule 5: a blocked route shows a reason long enough to name its cause', async ($, on) => {
  const why = 'No role-compatible model is available for team-plan-critic-codex. All Builders must use codex; the other provider is reserved for independent review.'
  opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex'), planRow(null, { role: 'team-plan-critic-codex', modelId: null, displayName: null, decision: 'WAIT', why }), { ...planRow(null), role: 'Builder', modelId: null, displayName: null, decision: 'NO_PROVIDER_AVAILABLE', why: 'No role-compatible model is available for Builder. All Builders must use codex; the other provider is reserved for independent review.' }] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = await lines(ui)
  expect(all).toContain(`  team-plan-critic-codex | not assigned | waiting: ${why}`)
  expect(all).toContain('  Builder | not assigned | no_provider_available')
  await ui.unmount()
})

const noWindows = { claude: { tier: null, expectedDeadTimeMs: null, windows: [] }, codex: { tier: null, expectedDeadTimeMs: null, windows: [] } }
for (const [name, sources] of [
  ['no pacing and no plan', { pacing: 'fail', routes: 'fail' }],
  ['pacing without a plan', { pacing: pacingBase(), routes: 'fail' }],
  ['a plan without pacing', { pacing: 'fail', routes: { fingerprint: 'f', rows: [planRow('codex')] } }],
  ['providers with empty windows', { pacing: pacingBase({ providers: noWindows }), routes: { fingerprint: 'f', rows: [planRow('codex')] } }],
  ['an invalid observation time', { pacing: pacingBase({ quotaObservedAt: 'garbage' }), routes: { fingerprint: 'f', rows: [planRow('codex')] } }],
] as const) test(`M17 inc2 rule 6: ${name} renders without throwing`, async ($, on) => {
  opsWorld(on, sources)
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = await lines(ui)
  expect(all.length).toBeGreaterThan(0)
  expect(all.join('\n')).not.toMatch(/NaN|Invalid|undefined/)
  if (name === 'no pacing and no plan') { expect(all).toContain('Quota: unavailable'); expect(all).toContain('Routing information unavailable') }
  if (name === 'a plan without pacing') { expect(all).toContain('Quota: unavailable'); expect(all.some(text => text.includes('Builder | M (codex) | routed'))).toBe(true) }
  if (name === 'pacing without a plan') { expect(all).toContain('Routing information unavailable'); expect(all.some(text => text.startsWith('claude: 5h 80% remaining'))).toBe(true) }
  if (name === 'providers with empty windows') expect(all).toEqual(expect.arrayContaining(['claude: data unavailable', 'codex: data unavailable']))
  await ui.unmount()
})

test('M17 inc2 rule 8: the pane shape tag changed and a state missing the new fields still renders', () => {
  // The tag is what makes the host decline a state an earlier version stored; it must differ from the earlier one.
  // (A test hook cannot seed another shape into the host's state, so the tolerance is proved on the row builder.)
  expect(PANE_SHAPE).not.toBe('pane-1')
  const old = { quota: ['claude: week 75% (resets 2026-01-02T00:00:00Z)'], plan: [], running: [], verdicts: null } as never
  const rows = paneRows(old, GENERATED_MS, () => 'never called')
  expect(rows).toEqual(['claude: week 75% (resets 2026-01-02T00:00:00Z)', 'Routing information unavailable', 'Running: none', 'Verdicts: unavailable'])
  expect(paneRows({ quota: [], quotaMeta: null, plan: [], running: [], verdicts: null }, GENERATED_MS, () => 'x')[0]).toBe('Quota: unavailable')
})

test('M17 inc2 acceptance: the age is that of the observed quota, never of the response time', async ($, on) => {
  // Response is "now" (14:05Z); the quota was observed at 12:00Z: the age is 2h 5m, not under 1m.
  opsWorld(on, { pacing: pacingBase({ generatedAt: RESPONDED, quotaObservedAt: GENERATED }), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const data = (await lines(ui)).find(text => text.startsWith('Data:')) as string
  expect(data).toMatch(/, 2h 5m old$/)
  const expectedTime = new Date(GENERATED).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase()
  expect(data.startsWith(`Data: ${expectedTime},`) || data.startsWith(`Data: ${shortDate(GENERATED)},`)).toBe(true)
  await ui.unmount()
})
test('M17 inc2 acceptance: no observation time never falls back to the response time', async ($, on) => {
  opsWorld(on, { pacing: pacingBase({ generatedAt: RESPONDED, quotaObservedAt: null }), routes: { fingerprint: 'f', rows: [planRow('codex')] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect((await lines(ui)).find(text => text.startsWith('Data:'))).toBe('Data: No information')
  await ui.unmount()
})

// Blocker 1: the producer's own waiting row (routing-input-cache.js 230-233, team-plan.js 8-11) has provider null and names the provider in its reason.
const producerWait = { role: 'Builder', provider: null, modelId: null, displayName: null, decision: 'WAIT_FOR_AVAILABLE_PROVIDER', why: 'No eligible provider is available for Builder right now: opencode-go confirmed exhausted by the Router' }
test('M17 inc2 blocker 1: a provider named in the reason of a waiting row stays visible as unavailable', async ($, on) => {
  opsWorld(on, { pacing: pacingBase({ preferredProvider: 'codex', nextWriter: 'team-builder-codex' }), routes: { fingerprint: 'f', rows: [planRow('codex', { role: 'Reviewer' }), producerWait] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  const all = await lines(ui)
  expect(all).toContain('opencode-go: data unavailable')
  expect(all.some(text => text.includes('Builder | not assigned | waiting: No eligible provider is available for Builder right now: opencode-go'))).toBe(true)
  await ui.unmount()
})
test('M17 inc2 blocker 1: a loaded plan that does not mention the provider keeps it hidden', async ($, on) => {
  opsWorld(on, { pacing: pacingBase({ preferredProvider: 'codex', nextWriter: 'team-builder-codex' }), routes: { fingerprint: 'f', rows: [planRow('codex'), { ...producerWait, why: 'No eligible provider is available for Builder right now: nothing else named' }] } })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect((await lines(ui)).join('\n')).not.toContain('opencode-go')
  await ui.unmount()
})
test('M17 inc2 blocker 1: when the plan did not load, every provider with no data is listed', async ($, on) => {
  opsWorld(on, { pacing: pacingBase({ preferredProvider: 'codex', nextWriter: 'team-builder-codex' }), routes: 'fail' })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect(await lines(ui)).toContain('opencode-go: data unavailable')
  await ui.unmount()
})

// Blocker 2: one renderer, two lengths. The pane keeps 160 code points; the per-prompt context and the session notice keep 60.
test('M17 inc2 blocker 2: the pane shows 160 reason characters, the prompt context and the notice 60, for the same plan', async ($, on) => {
  const why = `${'r'.repeat(150)}`
  const prompts: Array<{ context?: readonly string[] }> = []
  const notices: string[] = []
  opsWorld(on, { pacing: pacingBase(), routes: { fingerprint: 'f', rows: [planRow('codex', { role: 'Wait', decision: 'WAIT', waitUntil: null, why })] } }, undefined, prompts)
  on('session.append', { door: 'note' } as never, async (_: unknown, e: any, next: any) => { notices.push((e.message.content[0] as { text: string }).text); return next(e) })
  await submit($)
  const ui = await $.ui.mount(pane)
  expect((await lines(ui)).some(text => text.includes(`waiting: ${why}`))).toBe(true)
  const context = (prompts[0].context ?? []).find(text => text.includes('Wait |')) as string
  expect(context).toContain(`waiting: ${'r'.repeat(57)}...`)
  expect(context).not.toContain('r'.repeat(58))
  expect(notices.join('\n')).toContain(`waiting: ${'r'.repeat(57)}...`)
  expect(notices.join('\n')).not.toContain('r'.repeat(58))
  await ui.unmount()
})
