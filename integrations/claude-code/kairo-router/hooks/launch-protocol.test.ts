import { expect, test } from 'claude-code/testing'
import { LAUNCH_DIRECTIVE_V1, LAUNCH_ENVELOPE_V1, MATRIX, applyDirective, CONTAINMENT_MODES, isNativeClaudeSubagent, bindingError, cachedDirectiveCurrent, cachedRestrictions, classifyReply, fileStateFromStatus, learnDirective, launchFacts, roleMarker, HOOK_ROWS, newSessionState, rememberHandover, claimHandover, settleHandover, restrictionKnown, routeReadBudget, stage1, stage2, validateDirective } from './launch-protocol'
import { agentDefinitionDispatch, launchConformance, launchScope } from './launch-protocol'
import type { ChannelState, Directive, FileState } from './launch-protocol'

test('S8: a composed transport uses trusted route identity instead of definition text', () => {
  const name = 'kairo-codex'
  const scope = launchScope({ decided: true })
  const route = { provider: 'codex', model: 'sol' }
  const dispatch = agentDefinitionDispatch(name, 'Older transport definition.')
  const input = { scope, route, name, dispatch }
  expect(launchConformance({ ...input, trustedIdentity: 'composed_transport' })).toEqual({ allow: true, code: 'SCOPE_ROUTE_DECIDED' })
  expect(launchConformance(input)).toMatchObject({ allow: false, code: 'AGENT_DISPATCH_MISMATCH', reason: expect.stringContaining('not the Kairo transport for codex') })
  expect(launchConformance({ ...input, route: { ...route, provider: 'claude' }, trustedIdentity: 'composed_transport' })).toMatchObject({ allow: false, code: 'AGENT_DISPATCH_MISMATCH', reason: expect.stringContaining('not a way to run claude') })
})

const NOW = Date.parse('2026-11-09T12:00:00.000Z')
const iso = (offset: number) => new Date(NOW + offset).toISOString()
const binding = { sessionId: 'sess-1', attemptId: 'attempt-1', now: NOW }
const stamps = (extra = {}) => ({ projectKey: 'abcd1234abcd1234', sessionId: 'sess-1', attemptId: 'attempt-1', protocolVersion: LAUNCH_DIRECTIVE_V1, issuedAt: iso(-1000), expiresAt: iso(299_000), ...extra })
const p14 = (extra: Record<string, unknown> = {}): Directive => ({
  schema: LAUNCH_DIRECTIVE_V1, row: 'P14', action: 'redirect', target: { provider: 'codex', model: 'sol', agent: null, effort: null }, reasonCode: 'ROUTED_OPERATIONAL', id: 'dir-p14',
  identity: { state: 'unlinked', taskId: null, admissionBound: false }, qualification: { state: 'ok', qualified: ['codex', 'claude'], s5Excluded: [], eligible: ['codex', 'claude'], candidates: [{ provider: 'codex', model: 'sol', agent: null, effort: null }, { provider: 'claude', model: 'sonnet', agent: null, effort: null }] },
  restrictions: { exhaustionRead: 'ok', ignored: [], confirmed: [] }, credit: { selection: 'none', independence: 'none' }, routing: { ledger: 'operational', trace: 'operational' }, traceClass: 'operational',
  attempt: { kind: 'initial', replacementAllowed: true }, activation: { state: 'effective', protocolVersions: [LAUNCH_DIRECTIVE_V1], consumers: ['hook', 'team-exec', 'service-route'] }, stamps: stamps(), ...extra,
}) as Directive
const keep = (): Directive => ({ ...p14(), row: 'P15', action: 'keep', reasonCode: 'CONTINUITY_KEEP', routing: { ledger: 'continuity', trace: 'continuity' }, traceClass: 'continuity', target: undefined }) as Directive
const stdout = (value: unknown) => ({ exitCode: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '', timedOut: false })
const bound = () => { const state = newSessionState('sess-1'); state.projectKey = 'abcd1234abcd1234'; return state }
const classify = (reply: any, state = bound()) => classifyReply(reply, state, binding, [LAUNCH_DIRECTIVE_V1])
const envelope = (state: string, extra = {}) => ({ schema: LAUNCH_ENVELOPE_V1, state, protocolVersion: LAUNCH_DIRECTIVE_V1, sessionId: 'sess-1', attemptId: 'attempt-1', ...extra })

test('a well-formed bound directive is valid; the closed matrix and per-row invariants reject every tamper', () => {
  expect(validateDirective(p14()).valid).toBe(true)
  expect(validateDirective(keep()).valid).toBe(true)
  const tampers: Array<[string, Record<string, unknown>]> = [
    ['credit on an operational row', { credit: { selection: 'provisional', independence: 'provisional' } }], ['row lie', { row: 'P12' }], ['unknown row', { row: 'P99' }],
    ['reason does not match', { reasonCode: 'CONTINUITY_KEEP' }], ['target missing on redirect', { target: undefined }], ['target outside eligible', { target: { provider: 'opencode', model: 'x' } }],
    ['target model edited', { target: { provider: 'codex', model: 'opus', agent: null, effort: null } }], ['candidates not the qualified providers', { qualification: { ...p14().qualification, candidates: [] } }],
    ['attempt stamp is a number', { stamps: stamps({ attemptId: 5 }) }], ['window inverted', { stamps: stamps({ expiresAt: iso(-5000) }) }], ['extra key', { extra: true }],
    ['activation pending', { activation: { state: 'pending', protocolVersions: [], consumers: [] } }], ['eligible lists a restricted provider', { restrictions: { exhaustionRead: 'ok', ignored: [], confirmed: [{ provider: 'codex', source: 'marker', verified: true, expiresAt: iso(1000) }] } }],
  ]
  for (const [name, change] of tampers) expect(validateDirective({ ...p14(), ...change }).valid).toBe(false)
})

test('classification: every reply lands in exactly one channel state', () => {
  expect(classify(undefined).state).toBe('transport_error')
  expect(classify({ exitCode: 0, stdout: '', stderr: '', timedOut: true }).state).toBe('transport_error')
  expect(classify({ exitCode: 137, stdout: '', stderr: 'killed', timedOut: false }).state).toBe('transport_error')
  expect(classify(stdout('')).state).toBe('transport_error')
  expect(classify({ exitCode: 1, stdout: 'Unknown option "--launch-protocol"', stderr: '', timedOut: false }).state).toBe('protocol_unsupported')
  expect(classify(stdout('not json')).state).toBe('malformed')
  expect(classify(stdout('[]')).state).toBe('malformed')
  expect(classify(stdout({ schema: 'kairo.launch-directive/v9' })).state).toBe('malformed')
  expect(classify(stdout(envelope('protocol_unsupported'))).state).toBe('protocol_unsupported')
  expect(classify(stdout(envelope('contract_inactive', { protocolVersion: null }))).state).toBe('negotiation_incomplete')
  expect(classify(stdout(envelope('contract_corrupt'))).state).toBe('envelope_corrupt')
  expect(classify(stdout(envelope('contract_inactive'))).state).toBe('envelope_inactive')
  expect(classify(stdout(envelope('something_else'))).state).toBe('malformed')
  expect(classify(stdout(p14())).state).toBe('valid_directive')
})

test('binding: another session, attempt, project, an expired, future or too long window and a reuse are rejected', () => {
  const state = newSessionState('sess-1')
  expect(bindingError(state, stamps(), binding)).toMatch(/project key is not known/)
  state.projectKey = 'abcd1234abcd1234'
  expect(bindingError(state, stamps(), binding)).toBeUndefined()
  expect(bindingError(state, stamps({ sessionId: 'sess-2' }), binding)).toMatch(/another session/)
  expect(bindingError(state, stamps({ attemptId: 'attempt-2' }), binding)).toMatch(/another attempt/)
  expect(bindingError(state, stamps({ attemptId: null }), binding)).toMatch(/another attempt/)
  expect(bindingError(state, stamps({ expiresAt: iso(-1) }), binding)).toMatch(/expired/)
  expect(bindingError(state, stamps({ issuedAt: iso(600_000), expiresAt: iso(900_000) }), binding)).toMatch(/future/)
  expect(bindingError(state, stamps({ issuedAt: iso(1), expiresAt: iso(60_000) }), binding)).toMatch(/future/)
  expect(bindingError(state, stamps({ issuedAt: iso(0), expiresAt: iso(60_000) }), binding)).toBeUndefined()
  expect(bindingError(state, stamps({ expiresAt: iso(86_400_000) }), binding)).toMatch(/window/)
  expect(bindingError(state, stamps({ projectKey: 'ffffffffffffffff' }), binding)).toMatch(/another project/)
  state.used.add('attempt-1')
  expect(bindingError(state, stamps(), binding)).toMatch(/already applied/)
  expect(classify(stdout(p14()), state).state).toBe('malformed')
})

test('a redirect for a gentle-ai actor is not applicable', () => {
  expect(classifyReply(stdout(p14()), bound(), binding, [LAUNCH_DIRECTIVE_V1], true).state).toBe('malformed')
  expect(classifyReply(stdout(keep()), bound(), binding, [LAUNCH_DIRECTIVE_V1], true).state).toBe('valid_directive')
})

test('stage 1 and stage 2: every input reaches exactly one state and one row, and only X1 can drop a known restriction', () => {
  const channels: ChannelState[] = ['transport_error', 'malformed', 'protocol_unsupported', 'negotiation_incomplete', 'envelope_corrupt']
  const files: FileState[] = ['absent', 'corrupt', 'disabled', 'enabled_effective', 'enabled_not_effective']
  let combinations = 0
  for (const channel of channels) for (const file of files) for (const cached of [false, true]) for (const tr of [false, true]) for (const k of [false, true]) {
    combinations++
    const state = stage1(channel, file, cached)
    expect(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']).toContain(state)
    const row = stage2(state, tr, k)
    if (k && row.row !== 'X1') expect(row.action).toBe('deny')
    if (state === 'S1') expect(row.row).toBe('X1')
    if (row.row === 'X7') expect(k && state !== 'S1').toBe(false)
    // S12 (supersedes MA2 F5): without a task marker the only denials were X6 (a confirmed restriction); an unresolvable scope (a corrupt, effective or recently effective
    // contract with no decision: S2, S3, S4, S6) is now denied for a wrapper or a gentle-ai actor too (the native subagent is denied by X7 as before).
    if (row.action === 'deny' && !tr && !['S2', 'S3', 'S4', 'S6'].includes(state)) expect(row.row).toBe('X6')
    if (!k && ['S2', 'S3', 'S4', 'S6'].includes(state)) expect(row.action).toBe('deny')
    expect(stage2(state, tr, k)).toEqual(row)
  }
  expect(combinations).toBe(5 * 5 * 2 * 2 * 2)
})

// L7 (F2): X1 is the legacy route for a wrapper or a gentle-ai actor; a native Claude subagent in S1 (a disabled contract next to a failed channel) meets the closed X7.
test('stage2: a native Claude subagent never takes X1; every other launch keeps it', () => {
  expect(stage2('S1', false, false)).toMatchObject({ row: 'X1', action: 'keep' })
  expect(stage2('S1', true, true)).toMatchObject({ row: 'X1', action: 'keep' })
  expect(stage2('S1', false, false, true)).toMatchObject({ row: 'X7', action: 'deny', code: 'CONTAINMENT_UNVERIFIED' })
  expect(stage2('S1', false, true, true)).toMatchObject({ row: 'X6', action: 'deny', code: 'WAIT_FOR_AVAILABLE_PROVIDER' })
  expect(isNativeClaudeSubagent('team-explorer', false)).toBe(true)
  expect(isNativeClaudeSubagent('kairo-claude', false)).toBe(false)
  expect(isNativeClaudeSubagent('review-risk', true)).toBe(false)
})

test('stage tables: the exact S1 to S7 and X1 to X7 cells', () => {
  expect(stage1('transport_error', 'disabled', false)).toBe('S1')
  expect(stage1('envelope_corrupt', 'disabled', false)).toBe('S2')
  expect(stage1('transport_error', 'corrupt', true)).toBe('S2')
  expect(stage1('malformed', 'enabled_effective', true)).toBe('S3')
  expect(stage1('malformed', 'enabled_not_effective', true)).toBe('S4')
  expect(stage1('malformed', 'enabled_not_effective', false)).toBe('S5')
  expect(stage1('malformed', 'absent', true)).toBe('S6')
  expect(stage1('malformed', 'absent', false)).toBe('S7')
  expect(stage2('S1', true, true).row).toBe('X1')
  expect(stage2('S3', true, false)).toMatchObject({ row: 'X2', action: 'deny', code: 'ADMISSION_UNAVAILABLE' })
  expect(stage2('S2', true, false)).toMatchObject({ row: 'X3', code: 'ADMISSION_STATE_UNKNOWN' })
  expect(stage2('S6', true, false)).toMatchObject({ row: 'X4', code: 'ADMISSION_STATE_UNKNOWN' })
  expect(stage2('S4', true, false)).toMatchObject({ row: 'X5', code: 'ADMISSION_STATE_UNKNOWN' })
  expect(stage2('S3', true, true).row).toBe('X2')
  expect(stage2('S3', false, true)).toMatchObject({ row: 'X6', code: 'WAIT_FOR_AVAILABLE_PROVIDER' })
  for (const s of ['S5', 'S7'] as const) expect(stage2(s, true, false)).toMatchObject({ row: 'X7', action: 'keep' })
  // S12 (supersedes MA2 F5): an unresolvable scope is denied for an unmarked launch too (it used to be the degraded X7 keep); S5 and S7 stay X7 keep (the contract is not effective).
  expect(stage2('S3', false, false)).toMatchObject({ row: 'X2', action: 'deny', code: 'ADMISSION_UNAVAILABLE' })
  expect(stage2('S2', false, false)).toMatchObject({ row: 'X3', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN' })
  expect(stage2('S2', false, false).detail).toContain('Fix:')
  expect(stage2('S6', false, false)).toMatchObject({ row: 'X4', action: 'deny' })
  expect(stage2('S4', false, false)).toMatchObject({ row: 'X5', action: 'deny' })
  for (const s of ['S5', 'S7'] as const) expect(stage2(s, false, false)).toMatchObject({ row: 'X7', action: 'keep' })
  expect(stage2('S2', false, true)).toMatchObject({ row: 'X6', action: 'deny' })
})

test('the file state comes from the core status: a failed query is corrupt, never disabled or absent', () => {
  const status = (value: unknown) => stdout(value)
  expect(fileStateFromStatus(undefined, true)).toBe('corrupt')
  expect(fileStateFromStatus({ exitCode: 1, stdout: '', stderr: '', timedOut: false }, true)).toBe('corrupt')
  expect(fileStateFromStatus(status('nope'), true)).toBe('corrupt')
  expect(fileStateFromStatus(status({ action: 'status', state: 'invalid', reason: 'corrupt' }), true)).toBe('corrupt')
  expect(fileStateFromStatus(status({ action: 'status', state: 'inactive', reason: 'absent' }), true)).toBe('absent')
  expect(fileStateFromStatus(status({ action: 'status', state: 'inactive', reason: 'disabled' }), true)).toBe('disabled')
  const effective = { schema: 'kairo.admission-state/v1', action: 'status', state: 'active', effective: true, activation: { protocolVersions: [LAUNCH_DIRECTIVE_V1], consumers: ['hook'] } }
  expect(fileStateFromStatus(status(effective), true)).toBe('enabled_effective')
  expect(fileStateFromStatus(status({ ...effective, effective: false }), true)).toBe('enabled_not_effective')
  expect(fileStateFromStatus(status({ ...effective, activation: { protocolVersions: [], consumers: ['hook'] } }), true)).toBe('enabled_not_effective')
  expect(fileStateFromStatus(status({ action: 'status', state: 'active', reason: 'enabled' }), false)).toBe('enabled_not_effective')
})

test('learning a directive: bound project, cached restrictions only from verified core markers, expiry never extended', () => {
  const state = bound()
  const withMarker = (expiresAt: string, exhaustionRead = 'ok') => p14({ restrictions: { exhaustionRead, ignored: [], confirmed: [{ provider: 'codex', source: 'marker', verified: true, expiresAt }] }, qualification: { ...p14().qualification, eligible: ['claude'] }, target: { provider: 'claude', model: 'sonnet', agent: null, effort: null } })
  learnDirective(state, withMarker(iso(1_800_000)), NOW)
  expect(cachedDirectiveCurrent(state, NOW)).toBe(true)
  expect(cachedDirectiveCurrent(state, NOW + 400_000)).toBe(false)
  expect(restrictionKnown(state, 'codex', NOW)).toBe(true)
  expect(restrictionKnown(state, 'claude', NOW)).toBe(false)
  expect(cachedRestrictions(state, NOW)[0].expiresAt).toBe(iso(1_800_000))
  // Re-reading never renews: later the same record still carries the core's expiry, and past it, nothing is declared.
  expect(cachedRestrictions(state, NOW + 900_000)[0].expiresAt).toBe(iso(1_800_000))
  expect(cachedRestrictions(state, NOW + 1_900_000)).toEqual([])
  // A readable source that lists nothing replaces the cache; an unreadable one keeps what is still current.
  learnDirective(state, p14({ restrictions: { exhaustionRead: 'unreadable', ignored: [], confirmed: [] } , row: 'P13', action: 'keep', reasonCode: 'EXHAUSTION_UNKNOWN', routing: { ledger: 'continuity', trace: 'continuity' }, traceClass: 'continuity', target: undefined }), NOW + 1000)
  expect(restrictionKnown(state, 'codex', NOW + 1000)).toBe(true)
  learnDirective(state, p14(), NOW + 2000)
  expect(restrictionKnown(state, 'codex', NOW + 2000)).toBe(false)
  // A marker beyond the five hour core window, or from an unverified source, is never carried.
  const far = bound()
  learnDirective(far, withMarker(iso(6 * 3600_000)), NOW)
  expect(cachedRestrictions(far, NOW)).toEqual([])
})

test('applyDirective: deny denies, keep returns the input, redirect rewrites exactly the target or waits', () => {
  const input = { subagent_type: 'team-builder' }
  const denied = applyDirective({ ...p14(), row: 'P16', action: 'deny', reasonCode: 'WAIT_FOR_AVAILABLE_PROVIDER', routing: { ledger: 'none', trace: 'denied' }, traceClass: 'denied', target: undefined } as Directive, input, () => { throw new Error('no rewrite on deny') })
  expect(denied).toMatchObject({ action: 'deny', code: 'WAIT_FOR_AVAILABLE_PROVIDER' })
  expect(applyDirective(keep(), input, () => { throw new Error('no rewrite on keep') })).toEqual({ action: 'keep', input })
  const redirected = applyDirective(p14(), input, target => ({ subagent_type: `kairo-${target.provider}` }))
  expect(redirected).toMatchObject({ action: 'redirect', input: { subagent_type: 'kairo-codex' } })
  const unrepresentable = applyDirective(p14(), input, () => undefined)
  expect(unrepresentable).toMatchObject({ action: 'deny', code: 'TARGET_UNREPRESENTABLE' })
  expect((unrepresentable as { text: string }).text).toContain('no other model was substituted')
})

// MA31: a linked task needs governance, and an agent with no authorized route is denied with its own reason, never kept silently.
const p17 = (extra: Record<string, unknown> = {}): Directive => ({ ...p14(), row: 'P17', action: 'deny', reasonCode: 'NO_AUTHORIZED_ROUTE', routing: { ledger: 'none', trace: 'denied' }, traceClass: 'denied', target: undefined,
  identity: { state: 'linked', taskId: 'task-1', admissionBound: false }, qualification: { state: 'scorer_failed', qualified: [], s5Excluded: [], eligible: [], candidates: [] }, ...extra }) as Directive

test('P17: the no-authorized-route denial is a known row, valid only for a non-admission-bound identity with a failed qualification (L7: also the deny of a contained role with no contained route, linked or not)', () => {
  expect(MATRIX.P17).toEqual({ action: 'deny', reasonCode: 'NO_AUTHORIZED_ROUTE', ledger: 'none', trace: 'denied', credit: 'none' })
  expect(validateDirective(p17()).valid).toBe(true)
  expect(classify(stdout(p17())).state).toBe('valid_directive')
  for (const identity of [{ state: 'unlinked', taskId: null, admissionBound: false }, { state: 'none', taskId: null, admissionBound: false }]) expect(validateDirective(p17({ identity })).valid).toBe(true)
  for (const change of [{ identity: { state: 'linked', taskId: 'task-1', admissionBound: true } }, { action: 'keep' },
    { reasonCode: 'CONTINUITY_KEEP' }, { credit: { selection: 'provisional', independence: 'provisional' } }, { qualification: { ...p14().qualification } }]) {
    expect(validateDirective(p17(change)).valid).toBe(false)
  }
})

test('P17 denial text names the agent, says it has no authorized route, and names the command that resolves it', () => {
  const denied = applyDirective(p17(), { subagent_type: 'kairo-builder' }, () => undefined)
  expect(denied).toMatchObject({ action: 'deny', code: 'NO_AUTHORIZED_ROUTE' })
  const text = (denied as { text: string }).text
  expect(text).toContain('(NO_AUTHORIZED_ROUTE, P17)')
  expect(text).toContain('kairo-builder')
  expect(text).toContain('no authorized route in the approved team')
  expect(text).toContain('unknown agent, or a role without a route')
  expect(text).toContain('kairo team show')
})

// MA30-A P12u: a linked review through the user's acknowledged manual seat is redirected and recorded, and earns no credit.
const p12u = (extra: Record<string, unknown> = {}): Directive => ({ ...p14(), row: 'P12u', reasonCode: 'ROUTED_UNVERIFIED_OVERRIDE', routing: { ledger: 'operational', trace: 'operational' }, traceClass: 'operational',
  identity: { state: 'linked', taskId: 'task-1', admissionBound: true },
  qualification: { state: 'ok', qualified: ['codex'], s5Excluded: [], eligible: ['codex'], candidates: [{ provider: 'codex', model: 'sol', agent: null, effort: null, capability: 'unverified' }] }, ...extra }) as Directive

test('P12u: the row is mirrored (redirect, operational ledger and trace, no credit) and valid only for the exact evidence', () => {
  expect(MATRIX.P12u).toEqual({ action: 'redirect', reasonCode: 'ROUTED_UNVERIFIED_OVERRIDE', ledger: 'operational', trace: 'operational', credit: 'none' })
  expect(validateDirective(p12u()).valid).toBe(true)
  expect(classify(stdout(p12u())).state).toBe('valid_directive')
  const plain = p12u().qualification.candidates.map(({ capability, ...c }: any) => c)
  for (const change of [{ qualification: { ...p12u().qualification, candidates: plain } }, { identity: { state: 'linked', taskId: 'task-1', admissionBound: false } }, { identity: { state: 'unlinked', taskId: null, admissionBound: true } },
    { credit: { selection: 'provisional', independence: 'provisional' } }, { routing: { ledger: 'linked', trace: 'governed-provisional' } }, { action: 'keep', target: undefined }, { reasonCode: 'ROUTED_LINKED' },
    { restrictions: { exhaustionRead: 'unreadable', ignored: [], confirmed: [] } }, { target: { provider: 'claude', model: 'sonnet', agent: null, effort: null } }]) {
    expect(validateDirective(p12u(change as Record<string, unknown>)).valid).toBe(false)
  }
})

test('P12u: applyDirective treats it as the redirect it is: the target is realized exactly or the launch waits', () => {
  const input = { subagent_type: 'kairo-quality-lead' }
  expect(applyDirective(p12u(), input, target => ({ subagent_type: `kairo-${target.provider}` }))).toMatchObject({ action: 'redirect', input: { subagent_type: 'kairo-codex' }, target: { provider: 'codex', model: 'sol' } })
  expect(applyDirective(p12u(), input, () => undefined)).toMatchObject({ action: 'deny', code: 'TARGET_UNREPRESENTABLE' })
})

test('P9 with the capability_unverified reason is a valid deny; any other reason is not', () => {
  const p9 = (reason?: string): Directive => ({ ...p14(), row: 'P9', action: 'deny', reasonCode: 'ELIGIBILITY_FAILURE', routing: { ledger: 'none', trace: 'denied' }, traceClass: 'denied', target: undefined,
    identity: { state: 'linked', taskId: 'task-1', admissionBound: true }, qualification: { state: 'scorer_failed', ...(reason ? { reason } : {}), qualified: [], s5Excluded: [], eligible: [], candidates: [] } }) as Directive
  expect(validateDirective(p9()).valid).toBe(true)
  expect(validateDirective(p9('capability_unverified')).valid).toBe(true)
  expect(validateDirective(p9('anything else')).valid).toBe(false)
  const denied = applyDirective(p9('capability_unverified'), { subagent_type: 'kairo-quality-lead' }, () => undefined)
  expect(denied).toMatchObject({ action: 'deny', code: 'ELIGIBILITY_FAILURE' })
})

test('the hook declares the extra rows it can apply in every launch fact', () => {
  expect(HOOK_ROWS).toEqual(['P12u'])
  const facts = launchFacts({ agent: 'kairo-quality-lead', originalProvider: 'codex', sessionId: 's', attemptId: 'a', attemptKind: 'initial', cached: [] })
  expect(facts.rows).toEqual(['P12u'])
})

test('M2 S4: a transport wrapper of a linked task declares the role of its exact Kairo-Role line; nothing else declares a role', () => {
  const base = { originalProvider: 'codex', sessionId: 's', attemptId: 'a', attemptKind: 'initial' as const, cached: [] }
  const prompt = 'Explore the module.\nKairo-Task-Id: task-1\nKairo-Role: Explorer\n'
  expect(roleMarker(prompt)).toBe('Explorer')
  expect(roleMarker('Kairo-Role: Test Repro Runner\r\n')).toBe('Test Repro Runner')
  expect(roleMarker('Kairo-Role: Explorer\nKairo-Role: Builder')).toBeUndefined()
  expect(roleMarker('mentions Kairo-Role: Explorer inline')).toBeUndefined()
  expect(roleMarker(undefined)).toBeUndefined()
  expect(launchFacts({ ...base, agent: 'kairo-codex', taskId: 'task-1', prompt })).toMatchObject({ agent: 'kairo-codex', role: 'Explorer', task: { id: 'task-1' } })
  // No role line, no linked task, or an agent that is not a transport: the facts are exactly what they were.
  expect('role' in launchFacts({ ...base, agent: 'kairo-codex', taskId: 'task-1', prompt: 'no marker' })).toBe(false)
  expect('role' in launchFacts({ ...base, agent: 'kairo-codex', prompt })).toBe(false)
  expect('role' in launchFacts({ ...base, agent: 'kairo-explorer', taskId: 'task-1', prompt })).toBe(false)
})

test('a redirect target may name the role the core resolved: a well formed one is valid, an empty or oversized one is not', () => {
  const target = (role: unknown) => ({ ...p14(), target: { ...p14().target, role } }) as unknown as Directive
  expect(validateDirective(target('Builder')).valid).toBe(true)
  expect(validateDirective(p14()).valid).toBe(true)
  for (const role of ['', 5, 'x'.repeat(81), 'a\u0000b']) expect(validateDirective(target(role)).valid).toBe(false)
})

// ---- L1: the contained Claude redirect (P12u that names a containment) and X7 failing closed for a native Claude subagent ----
const contained = (mode: string = 'read-only', extra: Record<string, unknown> = {}): Directive => ({ ...p12u(), identity: { state: 'unlinked', taskId: null, admissionBound: false },
  target: { provider: 'claude', model: 'sonnet', agent: null, effort: 'low', role: 'Explorer', containment: mode },
  qualification: { state: 'ok', qualified: ['claude'], s5Excluded: [], eligible: ['claude'], candidates: [{ provider: 'claude', model: 'sonnet', agent: null, effort: 'low' }] }, ...extra }) as Directive

test('the contained Claude redirect is a valid P12u only for a Claude target with a legal containment and a plain qualified candidate', () => {
  expect(CONTAINMENT_MODES).toEqual(['read-only', 'scratch-only'])
  for (const mode of CONTAINMENT_MODES) {
    expect(validateDirective(contained(mode)).valid).toBe(true)
    expect(classify(stdout(contained(mode))).state).toBe('valid_directive')
  }
  const target = (change: Record<string, unknown>) => ({ ...contained().target, ...change })
  for (const change of [{ target: target({ containment: 'write' }) }, { target: target({ containment: '' }) }, { target: target({ containment: 5 }) }, { target: target({ provider: 'codex' }) },
    { credit: { selection: 'provisional', independence: 'provisional' } }, { routing: { ledger: 'linked', trace: 'governed-provisional' } }, { action: 'keep', target: undefined }, { reasonCode: 'ROUTED_OPERATIONAL' },
    { qualification: { ...contained().qualification, eligible: [], qualified: ['claude'] } }, { qualification: { ...contained().qualification, candidates: [{ provider: 'claude', model: 'sonnet', agent: null, effort: 'low', capability: 'unverified' }] } }]) {
    expect(validateDirective(contained('read-only', change as Record<string, unknown>)).valid).toBe(false)
  }
})

// The admission-bound (linked) Reviewer on Claude is contained too: P12 keeps its credit, ledger and identity rules, and only gains the containment word.
const p12linked = (target: Record<string, any>): Directive => ({ ...p14(), row: 'P12', reasonCode: 'ROUTED_LINKED', credit: { selection: 'provisional', independence: 'provisional' },
  routing: { ledger: 'linked', trace: 'governed-provisional' }, traceClass: 'governed-provisional', identity: { state: 'linked', taskId: 'task-1', admissionBound: true }, target,
  qualification: { state: 'ok', qualified: [target.provider], s5Excluded: [], eligible: [target.provider], candidates: [{ provider: target.provider, model: target.model, agent: null, effort: target.effort }] } }) as Directive

test('a linked Reviewer (P12) on Claude may carry the read-only containment, keeps its credit and identity rules, and never on another provider', () => {
  const claudeTarget = { provider: 'claude', model: 'sonnet', agent: null, effort: 'low', role: 'Reviewer' }
  expect(validateDirective(p12linked(claudeTarget)).valid).toBe(true)
  expect(validateDirective(p12linked({ ...claudeTarget, containment: 'read-only' })).valid).toBe(true)
  expect(classify(stdout(p12linked({ ...claudeTarget, containment: 'read-only' }))).state).toBe('valid_directive')
  expect(validateDirective(p12linked({ ...claudeTarget, containment: 'write' })).valid).toBe(false)
  const codex = { provider: 'codex', model: 'sol', agent: null, effort: null, role: 'Reviewer' }
  expect(validateDirective(p12linked(codex)).valid).toBe(true)
  expect(validateDirective(p12linked({ ...codex, containment: 'read-only' })).valid).toBe(false)
})

test('the P12u of an acknowledged seat is unchanged by the containment rule: it still needs the admission binding and an unverified candidate', () => {
  expect(validateDirective(p12u()).valid).toBe(true)
  expect(validateDirective(p12u({ identity: { state: 'linked', taskId: 'task-1', admissionBound: false } })).valid).toBe(false)
})

test('X7 keeps for a wrapper or a gentle-ai actor and denies, with a remedy, for a native Claude subagent; no other row changes', () => {
  expect(stage2('S5', false, false)).toMatchObject({ row: 'X7', action: 'keep' })
  expect(stage2('S5', false, false, false)).toMatchObject({ row: 'X7', action: 'keep' })
  const denied = stage2('S5', false, false, true)
  expect(denied).toMatchObject({ row: 'X7', action: 'deny', code: 'CONTAINMENT_UNVERIFIED' })
  expect(denied.detail).toContain('Fix: launch it through its kairo-* wrapper')
  // S1 (X1) is no longer unchanged for a native launch (L7 F2, covered by its own test above).
  for (const [state, tr, k] of [['S3', true, false], ['S2', true, false], ['S3', false, true], ['S5', true, true]] as const) expect(stage2(state, tr, k, true)).toEqual(stage2(state, tr, k))
  for (const [name, gentle, native] of [['team-builder', false, true], ['kairo-explorer', false, true], ['team-reviewer-codex', false, true], ['general-purpose', false, true], ['kairo-claude', false, false],
    ['kairo-codex', false, false], ['kairo-opencode-go', false, false], ['review-risk', true, false], ['', false, false], [undefined, false, false]] as const) expect(isNativeClaudeSubagent(name, gentle)).toBe(native)
})

// ---- L11 N2: the contained_route_unavailable marker is valid only on the guard's own P17 shape ----
const marked = (d: Directive): Directive => ({ ...d, qualification: { ...d.qualification, reason: 'contained_route_unavailable' } }) as Directive
test('L11 N2 probe 3: the contained_route_unavailable marker is valid only on the converted P17; a P9, P10, P13 or P14 carrying it is invalid', () => {
  expect(validateDirective(marked(p17({ identity: { state: 'unlinked', taskId: null, admissionBound: false } }))).valid).toBe(true)
  expect(validateDirective(marked(p17())).valid).toBe(true)
  const p9 = { ...p14(), row: 'P9', action: 'deny', reasonCode: 'ELIGIBILITY_FAILURE', routing: { ledger: 'none', trace: 'denied' }, traceClass: 'denied', target: undefined,
    identity: { state: 'linked', taskId: 'task-1', admissionBound: true }, qualification: { state: 'scorer_failed', qualified: [], s5Excluded: [], eligible: [], candidates: [] } } as unknown as Directive
  const p10 = { ...p14(), row: 'P10', action: 'deny', reasonCode: 'WAIT_FOR_INDEPENDENT_REVIEW', routing: { ledger: 'none', trace: 'denied' }, traceClass: 'denied', target: undefined,
    identity: { state: 'linked', taskId: 'task-1', admissionBound: true }, qualification: { ...p14().qualification, s5Excluded: ['codex'], eligible: ['claude'] } } as unknown as Directive
  const p13 = { ...keep(), row: 'P13', reasonCode: 'EXHAUSTION_UNKNOWN', restrictions: { exhaustionRead: 'unreadable', ignored: [], confirmed: [] } } as unknown as Directive
  for (const [name, directive] of [['P9', p9], ['P10', p10], ['P13', p13], ['P14', p14()], ['P15', keep()]] as const) {
    expect(validateDirective(directive).valid, `${name} without the marker`).toBe(true)
    expect(validateDirective(marked(directive)).valid, `${name} with the marker`).toBe(false)
  }
  // The marker never lets a denial carry anything but the closed P17 shape: no target and no qualified candidates.
  expect(validateDirective(marked(p17({ qualification: { state: 'ok', qualified: ['claude'], s5Excluded: [], eligible: ['claude'], candidates: [{ provider: 'claude', model: 'sonnet', agent: null, effort: null }] } }))).valid).toBe(false)
  expect(validateDirective(marked(p17({ identity: { state: 'linked', taskId: 'task-1', admissionBound: true } }))).valid).toBe(false)
})

// ---- L2 U2 (batch 2): the hand-over bound in the session state ----------------------------------------------------------------------------------------------------
const D1 = 'a'.repeat(64), D2 = 'b'.repeat(64)
const stashed = () => { const state = newSessionState('sess-1'); rememberHandover(state, D1, { provider: 'codex', agentType: 'kairo-codex', contained: false }); return state }

test('hand-over binding: a digest this session stashed binds once, for the agent type it was handed to', () => {
  const state = stashed()
  const claimed = claimHandover(state, `sha=${D1}; kairo team exec --task-sha256 "$sha"`, 'kairo-codex')!
  expect(claimed).toMatchObject({ provider: 'codex', agentType: 'kairo-codex', contained: false, used: false })
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, 'kairo-codex')).toBeUndefined() // one guard question at a time
  settleHandover(claimed, false) // a guard deny, timeout or failure releases it: a retry binds
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, 'kairo-codex')).toBe(claimed)
  settleHandover(claimed, true)
  expect(claimed.used).toBe(true)
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, 'kairo-codex')).toBeUndefined()
})

test('hand-over binding: a bare digest, an unknown digest, another agent type, no agent type and a command with no digest bind nothing and consume nothing', () => {
  const state = stashed()
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D2}`, 'kairo-codex')).toBeUndefined()
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, 'kairo-builder')).toBeUndefined()
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, undefined)).toBeUndefined()
  expect(claimHandover(state, 'kairo team exec --provider codex', 'kairo-codex')).toBeUndefined()
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}${'c'.repeat(8)}`, 'kairo-codex')).toBeUndefined()
  expect(state.handovers.get(D1)!.used).toBe(false)
  expect(claimHandover(state, `kairo team exec --task-sha256 ${D1}`, 'kairo-codex')).toBeDefined()
})

test('hand-over binding: a command presenting two recorded digests binds neither; a new or reloaded session state is empty', () => {
  const state = stashed()
  rememberHandover(state, D2, { provider: 'claude', agentType: 'kairo-claude', contained: true })
  expect(claimHandover(state, `${D1} ${D2}`, 'kairo-codex')).toBeUndefined()
  expect(claimHandover(state, D2, 'kairo-claude')).toMatchObject({ contained: true, used: false })
  expect(claimHandover(newSessionState('sess-2'), `kairo team exec --task-sha256 ${D1}`, 'kairo-codex')).toBeUndefined()
})

test('hand-over binding: the record is bounded', () => {
  const state = newSessionState('sess-1')
  for (let n = 0; n < 250; n++) rememberHandover(state, n.toString(16).padStart(64, '0'), { provider: 'codex', agentType: 'kairo-codex', contained: false })
  expect(state.handovers.size).toBe(200)
  expect(state.handovers.has('0'.repeat(64))).toBe(false)
})

// M2 T4 (cold read): the first route read of a session runs in a cold core (module graph, official composition), so a legitimate launch is not denied (X7) for being first.
// Only the wait is longer, bounded: a read that does not answer in time is still no directive, and no directive is never an admission.
test('the first route read of a session gets the cold budget; once a valid directive was learned the warm one applies', () => {
  const state = newSessionState('sess-1')
  state.projectKey = 'abcd1234abcd1234'
  expect(routeReadBudget(state)).toEqual({ timeoutMs: 5000, boundMs: 5500 })
  learnDirective(state, p14(), NOW)
  expect(routeReadBudget(state)).toEqual({ timeoutMs: 2000, boundMs: 2000 })
  // A new session starts cold again; the hook-side bound stays above the process timeout and the cold budget stays finite.
  const fresh = routeReadBudget(newSessionState('sess-2'))
  expect(fresh.boundMs).toBeGreaterThan(fresh.timeoutMs)
  expect(fresh.boundMs).toBeLessThanOrEqual(6000)
})

test('a route read that timed out is still transport_error, so the launch of a native Claude subagent stays X7-closed (never admitted on an unverifiable route)', () => {
  const classified = classify({ timedOut: true })
  expect(classified.state).toBe('transport_error')
  expect(stage2('S3', false, false, true).row).toBe('X7')
})
