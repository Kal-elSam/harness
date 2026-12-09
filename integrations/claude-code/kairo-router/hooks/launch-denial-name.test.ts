import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { roleAgentName } from './register'

// L2 U2 correction F3: the launch-denial check evaluates the route's targetAgent, else the role's canonical agent name. A role whose name
// would collide with a transport (a custom role "Claude" would derive kairo-claude) has no role agent and is never evaluated as that
// transport. The plugin may import only its own files, so register.ts mirrors roleAgentName (src/global/intelligence/role-catalog.js);
// the fixtures below are the one reference set test/l2-u2-name-derivation.test.js compares with the core function.
const nameFixtures = /* role-agent-name-fixtures:start */
[["Explorer", "kairo-explorer"], ["Backend Builder", "kairo-backend-builder"], [" ODD Verify ", "kairo-odd-verify"], ["Deliverer", "kairo-deliverer"],
 ["", null], ["---", null], ["Claude", null], ["Codex", null], ["OpenCode Go", null], ["opencode_zen", null], ["Cursor", null], ["Gemini", null], ["OpenCode", null]]
/* role-agent-name-fixtures:end */
test('the mirrored role-agent name derivation gives the reference names, null for a transport', () => {
  for (const [role, expected] of nameFixtures) expect(roleAgentName(role)).toBe(expected)
})
const planFor = (role: string, provider: string) => ({
  fingerprint: `denial-${role}`,
  orchestrator: { role: 'orchestrator', model: 'Opus 5.5', permission: 'default' },
  rows: [{ role, provider, modelId: 'm', displayName: 'M', decision: 'ROUTED' }],
})
function world(on: On, role: string, provider: string, route: Record<string, unknown>) {
  const argvs: string[][] = []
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
      case 'check-agent': return out({ allowed: false, reason: 'denied for the test' })
      default: return { value: { exitCode: 1, stdout: '', stderr: '', timedOut: false } }
    }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  return { checked: () => argvs.filter(argv => argv[2] === 'check-agent').map(argv => argv[argv.indexOf('--agent') + 1]) }
}

test('F3: a role named like a transport is never evaluated as that transport', async ($, on) => {
  const w = world(on, 'Claude', 'claude', {})
  await $.session.start({ cwd: '/tmp/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'continue' })
  expect(w.checked()).not.toContain('kairo-claude')
  expect(w.checked()).toEqual([])
})

test('F3 previous behavior: the agent the core route names is the one evaluated', async ($, on) => {
  const w = world(on, 'Builder', 'claude', { targetAgent: 'team-builder' })
  await $.session.start({ cwd: '/tmp/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'continue' })
  expect(w.checked()).toEqual(['team-builder'])
})

test('F3 previous behavior: a non-Claude provider still evaluates its kairo-<provider> wrapper', async ($, on) => {
  const w = world(on, 'Builder', 'codex', {})
  await $.session.start({ cwd: '/tmp/project', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'continue' })
  expect(w.checked()).toEqual(['kairo-codex'])
})
