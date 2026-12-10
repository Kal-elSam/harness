import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// L2 U2 correction F3: the launch-denial check evaluates the route's targetAgent, else the canonical role-agent name the core's route carries
// (`roleAgentName`, the core's ONE derivation, src/global/intelligence/role-catalog.js). The plugin never derives it. A route without a usable
// name (null: a role named like a transport; absent: a route from an older CLI) has no native role agent: the row is unlaunchable and nothing is
// evaluated as that agent or as a transport.
const planFor = (role: string, provider: string) => ({
  fingerprint: `denial-${role}`,
  orchestrator: { role: 'orchestrator', model: 'Opus 5.5', permission: 'default' },
  rows: [{ role, provider, modelId: 'm', displayName: 'M', decision: 'ROUTED' }],
})
function world(on: On, role: string, provider: string, route: Record<string, unknown>, allowed: string[] = [], transportAnswer?: { exitCode?: number, stdout?: string, timedOut?: boolean }) {
  const argvs: string[][] = []
  const prompts: Array<Record<string, unknown>> = []
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', (_, e) => {
    if (String(e.path).endsWith('/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'kairo-router', version: '0.2.1' }) }
    throw new Error(`unexpected read ${e.path}`)
  })
  on('process.run', (_, e) => {
    const argv = e.argv as string[]
    argvs.push(argv)
    const out = (value: unknown) => ({ value: { exitCode: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '', timedOut: false } })
    switch (argv[2]) {
      case 'routes': return out(planFor(role, provider))
      case 'route': return out({ decision: 'ROUTED', provider, targetModel: 'm', ...route })
      case 'check-agent':
        if (transportAnswer && argv[argv.indexOf('--agent') + 1] === 'kairo-claude') return { value: { exitCode: 0, stdout: '', stderr: '', timedOut: false, ...transportAnswer } }
        return out(allowed.includes(argv[argv.indexOf('--agent') + 1]) ? { allowed: true } : { allowed: false, reason: 'denied for the test' })
      default: return { value: { exitCode: 1, stdout: '', stderr: '', timedOut: false } }
    }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => { prompts.push({ ...e }); return { text: e.text } })
  return { context: () => prompts.flatMap(p => (p.context as string[] | undefined) ?? []).join('\n'),
    checked: () => argvs.filter(argv => argv[2] === 'check-agent').map(argv => argv[argv.indexOf('--agent') + 1]) }
}

const planContext = async ($: any) => {
  await $.session.start({ cwd: '/tmp/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'continue' })
}

test('F3 (b): the role-agent name of the route is the one evaluated, whatever a local derivation would give', async ($, on) => {
  const w = world(on, 'Builder', 'claude', { roleAgentName: 'kairo-route-says-so' })
  await planContext($)
  expect(w.checked()).toEqual(['kairo-route-says-so'])
})

test('F3 (c): a Claude route with no roleAgentName (an older CLI) is unlaunchable and nothing is evaluated', async ($, on) => {
  const w = world(on, 'Deliverer', 'claude', {})
  await planContext($)
  expect(w.checked()).toEqual([])
  expect(w.context()).toContain('unlaunchable: Deliverer: no native agent is registered')
  expect(w.context()).not.toContain('| routed')
})

test('F3 (c): a null roleAgentName (a role named like a transport) is never evaluated as that transport and is unlaunchable', async ($, on) => {
  const w = world(on, 'Claude', 'claude', { roleAgentName: null })
  await planContext($)
  expect(w.checked()).not.toContain('kairo-claude')
  expect(w.checked()).toEqual([])
  expect(w.context()).toContain('unlaunchable: Claude: no native agent is registered')
})

for (const value of ['', '   ', 7, {}]) test(`F3 (c): a roleAgentName of ${JSON.stringify(value)} counts as absent`, async ($, on) => {
  const w = world(on, 'Builder', 'claude', { roleAgentName: value })
  await planContext($)
  expect(w.checked()).toEqual([])
  expect(w.context()).toContain('unlaunchable: Builder: no native agent is registered')
})

test('F3 previous behavior: the agent the core route names is the one evaluated, ahead of roleAgentName', async ($, on) => {
  const w = world(on, 'Builder', 'claude', { targetAgent: 'team-builder', roleAgentName: 'kairo-builder' })
  await planContext($)
  expect(w.checked()).toEqual(['team-builder'])
})

test('F3 previous behavior: a non-Claude provider still evaluates its kairo-<provider> wrapper', async ($, on) => {
  const w = world(on, 'Builder', 'codex', {})
  await planContext($)
  expect(w.checked()).toEqual(['kairo-codex'])
})

// L2 U4 follow-up: a Claude route with no installed role agent but an installed kairo-claude is launchable through it (the core's route says so in
// `launchTransport`, with the same rule as the team tree, the Deliverer exclusion included); the plugin derives nothing. Without it, today's denial.
test('U4: a denied role agent with launchTransport kairo-claude (allowed by the core) is launchable through the transport', async ($, on) => {
  const w = world(on, 'Explorer', 'claude', { roleAgentName: 'kairo-explorer', launchTransport: 'kairo-claude' }, ['kairo-claude'])
  await planContext($)
  expect(w.checked()).toEqual(['kairo-explorer', 'kairo-claude'])
  expect(w.context()).not.toContain('unlaunchable')
  expect(w.context()).toContain('Explorer | M (claude) | routed')
})

test('U4: without launchTransport the denial of a Claude route with no role agent is what it was, and the transport is never evaluated', async ($, on) => {
  const w = world(on, 'Explorer', 'claude', { roleAgentName: 'kairo-explorer' }, ['kairo-claude'])
  await planContext($)
  expect(w.checked()).toEqual(['kairo-explorer'])
  expect(w.context()).toContain('unlaunchable: denied for the test')
})

test('U4: a Deliverer route carries no launchTransport (the core excludes it until T6): the row stays unlaunchable', async ($, on) => {
  const w = world(on, 'Deliverer', 'claude', { roleAgentName: 'kairo-deliverer' }, ['kairo-claude'])
  await planContext($)
  expect(w.checked()).toEqual(['kairo-deliverer'])
  expect(w.context()).toContain('unlaunchable: denied for the test')
})

test('U4: the transport is launchable only when the core allows it, and never overrides a route-named agent or a missing role agent name', async ($, on) => {
  const denied = world(on, 'Explorer', 'claude', { roleAgentName: 'kairo-explorer', launchTransport: 'kairo-claude' }, [])
  await planContext($)
  expect(denied.context()).toContain('unlaunchable: denied for the test')
})

test('U4: a route-named agent that is denied stays denied; a null roleAgentName stays unlaunchable', async ($, on) => {
  const named = world(on, 'Builder', 'claude', { targetAgent: 'team-builder', roleAgentName: 'kairo-builder', launchTransport: 'kairo-claude' }, ['kairo-claude'])
  await planContext($)
  expect(named.checked()).toEqual(['team-builder'])
  expect(named.context()).toContain('unlaunchable: denied for the test')
})

test('U4: a null roleAgentName is unlaunchable even with a launchTransport', async ($, on) => {
  const w = world(on, 'Claude', 'claude', { roleAgentName: null, launchTransport: 'kairo-claude' }, ['kairo-claude'])
  await planContext($)
  expect(w.checked()).toEqual([])
  expect(w.context()).toContain('unlaunchable: Claude: no native agent is registered')
})

// L2 U4 correction P1: a missing answer is not a permission. The denial of the role agent is cleared only by an EXPLICIT allow verdict of check-agent for the
// transport; a timeout, a non-zero exit, malformed output, a verdict without a boolean `allowed` and an explicit deny all keep it (fail closed).
const viaTransportRoute = { roleAgentName: 'kairo-explorer', launchTransport: 'kairo-claude' }
const failClosed: Array<[string, { exitCode?: number, stdout?: string, timedOut?: boolean }]> = [
  ['a timeout', { timedOut: true, stdout: JSON.stringify({ allowed: true }) }],
  ['a non-zero exit', { exitCode: 2, stdout: JSON.stringify({ allowed: true }) }],
  ['malformed JSON', { stdout: '{not json' }],
  ['empty output', { stdout: '' }],
  ['a verdict without the allowed field', { stdout: JSON.stringify({ reason: 'no verdict' }) }],
  ['a verdict whose allowed is not a boolean', { stdout: JSON.stringify({ allowed: 'yes' }) }],
  ['an explicit deny', { stdout: JSON.stringify({ allowed: false, reason: 'transport denied' }) }],
]
for (const [label, answer] of failClosed) test(`U4 P1: ${label} from check-agent for the transport keeps the denial of the role agent`, async ($, on) => {
  const w = world(on, 'Explorer', 'claude', viaTransportRoute, [], answer)
  await planContext($)
  expect(w.checked()).toEqual(['kairo-explorer', 'kairo-claude'])
  expect(w.context()).toContain('unlaunchable: denied for the test')
  expect(w.context()).not.toContain('Explorer | M (claude) | routed')
})

test('U4 P1: an explicit allow verdict for the transport clears the denial', async ($, on) => {
  const w = world(on, 'Explorer', 'claude', viaTransportRoute, [], { stdout: JSON.stringify({ allowed: true }) })
  await planContext($)
  expect(w.context()).toContain('Explorer | M (claude) | routed')
  expect(w.context()).not.toContain('unlaunchable')
})

// L2 U4 correction P2: the core carries the reason a delivering role is not launched through the transport (`launchTransportRefusal`); the plugin only
// appends it to the denial of the role agent, and derives nothing. Without the field the denial is what it was.
const REFUSAL = 'Not via kairo-claude until L2 T6 (MA55) authorizes delivery.'
test('U4 P2: a Claude Deliverer row with a launchTransportRefusal names L2 T6 and MA55 in its unlaunchable reason', async ($, on) => {
  const w = world(on, 'Deliverer', 'claude', { roleAgentName: 'kairo-deliverer', launchTransportRefusal: REFUSAL }, ['kairo-claude'])
  await planContext($)
  expect(w.checked()).toEqual(['kairo-deliverer'])
  // The table cuts a reason at 60 characters: the refusal leads the denial that stands, so L2 T6 and MA55 survive the cut.
  expect(w.context()).toContain(`unlaunchable: ${REFUSAL.slice(0, 40)}`)
  expect(w.context()).toContain('L2 T6')
  expect(w.context()).toContain('MA55')
})

test('U4 P2: without launchTransportRefusal the Deliverer denial is unchanged, and a refusal never makes a row launchable or replaces a route-named agent check', async ($, on) => {
  const plain = world(on, 'Deliverer', 'claude', { roleAgentName: 'kairo-deliverer' }, ['kairo-claude'])
  await planContext($)
  expect(plain.context()).toContain('unlaunchable: denied for the test')
  expect(plain.context()).not.toContain('T6')
})

test('U4 P2: a non-string launchTransportRefusal is ignored', async ($, on) => {
  const w = world(on, 'Deliverer', 'claude', { roleAgentName: 'kairo-deliverer', launchTransportRefusal: 7 }, ['kairo-claude'])
  await planContext($)
  expect(w.context()).toContain('unlaunchable: denied for the test')
  expect(w.context()).not.toContain('T6')
})
