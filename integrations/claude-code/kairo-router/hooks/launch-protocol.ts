// Hook side of the core-hook decision protocol (V2.2, S106 to S113): kairo.launch-directive/v1.
//
// The core decides; this module only (1) classifies one reply from `kairo team route --launch-protocol`, (2) checks that a
// directive is bound to THIS project, session and attempt and is current, (3) applies it through the single applyDirective(),
// and (4) when no valid directive exists, derives the transport rows S1 to S7 and X1 to X7 from facts the hook itself has.
// It holds no provider, score, independence, exhaustion or selection logic. Relative imports only: the plugin sandbox allows
// nothing else, so the schema check below mirrors the core's validator and a Node parity test pins the two together.

export const LAUNCH_DIRECTIVE_V1 = 'kairo.launch-directive/v1'
export const LAUNCH_ENVELOPE_V1 = 'kairo.launch-envelope/v1'
export const ADMISSION_STATE_V1 = 'kairo.admission-state/v1'
/** The longest window between issuedAt and expiresAt the hook accepts: the core stamps exactly five minutes. */
export const MAX_DIRECTIVE_WINDOW_MS = 5 * 60_000
/** The longest window a core exhaustion marker can have; a cached restriction never lives longer than this from now. */
export const MAX_RESTRICTION_WINDOW_MS = 5 * 3600_000

/** L7: the qualification reason of a P17 that converts what would have been a keep for a contained role; the hook applies it where the keep would have launched. */
export const CONTAINED_ROUTE_UNAVAILABLE = 'contained_route_unavailable'
/** The OS containment a redirect carries (L1): the permission of a role that must not write the project (read-only or scratch-only). */
export const CONTAINMENT_MODES = ['read-only', 'scratch-only']
export type AgentRedirect = { state: 'redirected' | 'refused', code: string, from: string, transport?: string, provider: string, model: string, effort?: string | null, reason: string, note?: string }
export type Target = { provider: string, model?: string | null, agent?: string | null, effort?: string | null, role?: string, containment?: string, agentRedirect?: AgentRedirect }

/**
 * G1: the governed identity of one launch through a transport wrapper, as the metadata lines the wrapper reads before the task. The wrapper
 * holds no model, provider or effort of its own; `team exec` binds the model and the effort again to the route's effective authority. A line
 * is emitted only for a fact the route named: the effort only when it is a valid token, the role only for a task-marked redirect.
 */
export function bridgeMetadata({ model, provider, effort, role, executionId }: { model: string, provider: string, effort?: string | null, role?: string | null, executionId: string }): string {
  return `kairo-model: ${model}\nkairo-provider: ${provider}\n`
    + (typeof effort === 'string' && /^[a-z][a-z0-9_-]*$/.test(effort) ? `kairo-effort: ${effort}\n` : '')
    + (role ? `kairo-role: ${role}\n` : '') + `Kairo-Execution-Id: ${executionId}\n`
}
/**
 * L2 U1: the task of a transport wrapper travels as DATA. The wrapper is an LLM agent: when it had to write the delegated task into a file itself, every
 * byte passed through the model, which re-typed `$`, backslashes, quotes and JSON lossy. The hook (which sees the exact Agent tool input) hands the task over
 * instead: it hands the bytes the wrapper would pipe (the role and execution lines, then the task) to `kairo team task-stash` on stdin (the core writes the private file;
 * a hooks module has no file access and no shell), reads the SHA-256 digest and path of that file back, and gives the wrapper only a path and a digest (`kairo-task-file:` and `kairo-task-sha256:` lines) beside the role and execution id lines: the wrapper prompt carries no task body. The wrapper feeds the file to
 * `kairo team exec --task-sha256 DIGEST`, and exec refuses the launch when the bytes are not those, so a wrapper never re-types and never runs a different file.
 * `kairo team task-stash --provider P --model M [--effort E]`: the file lives in <home>/.harness/task-handover (directory 0700, files 0600, named by its digest, pruned after a day); the digest is bound to the provider, model, effort, role and execution id of the attempt; stdout is the digest, a space and the path.
 */
const BRIDGE_IDENTITY_LINES = /^(?:kairo-role: [^\n]*\n)?Kairo-Execution-Id: [^\n]+\n/
const BRIDGE_HEAD = /^(kairo-model: [^\n]+\n(?:kairo-provider: [^\n]+\n)?(?:kairo-effort: [^\n]+\n)?)((?:kairo-role: [^\n]*\n)?Kairo-Execution-Id: [^\n]+\n)/
/** The metadata the hook built (`bridgeMetadata`) split from the rest: `route` (model, provider, effort lines), `task` (everything the wrapper pipes to `team exec`). */
export function splitBridgePrompt(prompt: string | undefined): { route: string, task: string } | undefined {
  const head = typeof prompt === 'string' ? BRIDGE_HEAD.exec(prompt) : null
  return head ? { route: head[1], task: prompt!.slice(head[1].length) } : undefined
}
/** One route line (`model`, `provider` or `effort`) of the metadata `splitBridgePrompt` returned, or undefined. */
export const routeLine = (route: string, key: string): string | undefined => new RegExp(`^kairo-${key}: ([^\\n]+)$`, 'm').exec(route)?.[1]
/**
 * The wrapper prompt of a redirected launch: the route lines, the hand-over lines (path and digest) and the role and execution id lines. It carries NO task body: an LLM
 * wrapper has nothing to re-type, and `kairo team exec` refuses a launch whose execution id the hook handed over when it omits the digest (the requirement is the core's
 * own record of the hand-over, never this text). The task bytes travel only in the hand-over file.
 */
export const withTaskHandover = (split: { route: string, task: string }, file: string, sha256: string) => `${split.route}kairo-task-file: ${file}\nkairo-task-sha256: ${sha256}\n${BRIDGE_IDENTITY_LINES.exec(split.task)?.[0] ?? ''}`
export const TASK_RESULT = /^([0-9a-f]{64}) (\/[^\n]+)$/
export type Directive = {
  schema: string, row: string, action: 'redirect' | 'keep' | 'deny', target?: Target, reasonCode: string, id: string,
  identity: { state: string, taskId: string | null, admissionBound: boolean },
  qualification: { state: string, reason?: string, qualified: string[], s5Excluded: string[], eligible: string[], candidates: Array<Target> },
  restrictions: { exhaustionRead: string, ignored: Array<{ provider: string, reason: string }>, confirmed: Array<{ provider: string, source: string, verified: boolean, expiresAt: string | null }> },
  credit: { selection: string, independence: string }, routing: { ledger: string, trace: string }, traceClass: string,
  attempt: { kind: string, replacementAllowed: boolean }, activation: { state: string, protocolVersions: string[], consumers: string[] },
  stamps: { projectKey: string, sessionId: string | null, attemptId: string | null, protocolVersion: string, issuedAt: string, expiresAt: string },
}

// ---- The closed matrix (mirror of the core's MATRIX; parity-tested) ----------------------------------------------------

const row = (action: string, reasonCode: string, ledger: string, trace: string, credit = 'none') => ({ action, reasonCode, ledger, trace, credit })
export const MATRIX: Record<string, { action: string, reasonCode: string, ledger: string, trace: string, credit: string }> = {
  P3: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P4: row('keep', 'GENTLE_NAME_CLAIM', 'none', 'legacy'),
  P5: row('deny', 'ADMISSION_UNAVAILABLE', 'none', 'denied'),
  P6: row('deny', 'MODEL_UNREPRESENTABLE', 'none', 'denied'),
  P7: row('keep', 'MODEL_UNREPRESENTABLE', 'continuity', 'continuity'),
  P8: row('deny', 'ADMISSION_UNAVAILABLE', 'none', 'denied'),
  P9: row('deny', 'ELIGIBILITY_FAILURE', 'none', 'denied'),
  P10: row('deny', 'WAIT_FOR_INDEPENDENT_REVIEW', 'none', 'denied'),
  P11: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P12g: row('keep', 'ROUTED_LINKED', 'linked', 'governed-provisional'),
  P12: row('redirect', 'ROUTED_LINKED', 'linked', 'governed-provisional', 'provisional'),
  P12u: row('redirect', 'ROUTED_UNVERIFIED_OVERRIDE', 'operational', 'operational'),
  P13a: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P13: row('keep', 'EXHAUSTION_UNKNOWN', 'continuity', 'continuity'),
  P14: row('redirect', 'ROUTED_OPERATIONAL', 'operational', 'operational'),
  P15: row('keep', 'CONTINUITY_KEEP', 'continuity', 'continuity'),
  P16: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P17: row('deny', 'NO_AUTHORIZED_ROUTE', 'none', 'denied'),
}
const REASON_CODES = ['CONTRACT_INACTIVE', 'ENVELOPE_NO_DIRECTIVE', 'WAIT_FOR_AVAILABLE_PROVIDER', 'GENTLE_NAME_CLAIM', 'ADMISSION_UNAVAILABLE', 'MODEL_UNREPRESENTABLE',
  'ELIGIBILITY_FAILURE', 'WAIT_FOR_INDEPENDENT_REVIEW', 'ROUTED_LINKED', 'EXHAUSTION_UNKNOWN', 'ROUTED_OPERATIONAL', 'CONTINUITY_KEEP', 'NO_AUTHORIZED_ROUTE', 'ROUTED_UNVERIFIED_OVERRIDE']
const ATTEMPT_KINDS = ['initial', 'handover', 'fallback', 'retry']
const TOP_KEYS = ['schema', 'row', 'action', 'target', 'reasonCode', 'identity', 'qualification', 'restrictions', 'credit', 'routing', 'traceClass', 'attempt', 'activation', 'id', 'stamps']

const token = (value: unknown, max = 80): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value)
// L2 S15 (L52): the closed shape of the record a directive target may carry (mirror of validAgentRedirect in src/global/team/launch-decision.js; parity-tested).
export const validAgentRedirect = (value: any): value is AgentRedirect => isObject(value) && ['redirected', 'refused'].includes(value.state) && token(value.code, 64) && token(value.from, 128) && token(value.provider, 40) && token(value.model, 160)
  && (value.transport === undefined || token(value.transport, 64)) && (value.effort === undefined || value.effort === null || token(value.effort, 40)) && token(value.reason, 1200) && (value.note === undefined || token(value.note, 1600))
  && (value.state === 'refused' || (token(value.transport, 64) && token(value.note, 1600)))
const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const subset = (a: string[], b: string[]) => a.every(item => b.includes(item))

// The contained redirect: Claude to Claude, the route's own qualified candidate, an eligible provider; never an unverified seat.
const containedRedirect = (d: any) => d.target?.provider === 'claude' && CONTAINMENT_MODES.includes(d.target.containment) && d.qualification.state === 'ok'
  && d.qualification.eligible.includes('claude') && d.qualification.candidates.some((c: any) => c.provider === 'claude' && c.model === (d.target.model ?? null) && c.capability === undefined)

const ROW_RULES: Record<string, (d: any) => boolean> = {
  P3: d => d.restrictions.confirmed.length > 0,
  P5: d => d.identity.state === 'task_unreadable' && d.identity.admissionBound,
  P6: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P7: d => d.identity.state !== 'task_unreadable' && d.qualification.state === 'ok',
  P8: d => d.identity.state === 'linked' && d.restrictions.exhaustionRead === 'unreadable' && d.qualification.state === 'ok',
  P9: d => d.identity.state === 'linked' && d.qualification.state === 'scorer_failed',
  P10: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P11: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P12g: d => d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.length > 0,
  P12: d => d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.includes(d.target?.provider),
  P13a: d => d.restrictions.exhaustionRead === 'unreadable' && d.restrictions.confirmed.length > 0,
  P13: d => d.restrictions.exhaustionRead === 'unreadable',
  // L1: a target that names a containment is the contained Claude redirect (a read-only or scratch-only role, no admission binding, no unverified seat);
  // every other P12u is the acknowledged manual seat exactly as before.
  P12u: d => (d.target?.containment !== undefined && containedRedirect(d))
    || (d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.includes(d.target?.provider)
      && d.qualification.candidates.some((c: any) => c.provider === d.target?.provider && c.model === (d.target?.model ?? null) && c.capability === 'unverified')),
  P14: d => d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.includes(d.target?.provider),
  // L7: P17 is also the deny of a contained role that has no verified contained route (any identity), so it needs no linked identity: it is a deny and only restricts.
  P17: d => !d.identity.admissionBound && d.qualification.state === 'scorer_failed',
}

/** Deep schema check, the closed combination list and the per-row invariants. A failure is an invalid directive, never permission. */
export function validateDirective(value: unknown): { valid: boolean, errors: string[] } {
  const errors: string[] = []
  const fail = (message: string) => { errors.push(message) }
  if (!isObject(value)) return { valid: false, errors: ['not an object'] }
  for (const key of Object.keys(value)) if (!TOP_KEYS.includes(key)) fail(`unknown key ${key}`)
  if (value.schema !== LAUNCH_DIRECTIVE_V1) fail('schema')
  const rule = MATRIX[value.row]
  if (!rule) fail('row')
  if (!['redirect', 'keep', 'deny'].includes(value.action)) fail('action')
  if (!REASON_CODES.includes(value.reasonCode)) fail('reasonCode')
  if (rule) {
    if (value.action !== rule.action) fail('action does not match row')
    if (value.reasonCode !== rule.reasonCode) fail('reasonCode does not match row')
    if (value.routing?.ledger !== rule.ledger || value.routing?.trace !== rule.trace || value.traceClass !== rule.trace) fail('routing class does not match row')
    if (value.credit?.selection !== rule.credit || value.credit?.independence !== rule.credit) fail('credit does not match row')
  }
  const hasTarget = value.target !== undefined
  if (hasTarget !== (value.action === 'redirect')) fail('target only on redirect')
  if (hasTarget && !(isObject(value.target) && token(value.target.provider, 40) && token(value.target.model ?? '', 160) && (value.target.role === undefined || token(value.target.role))
    && (value.target.containment === undefined || (CONTAINMENT_MODES.includes(value.target.containment) && value.target.provider === 'claude'))
    && (value.target.agentRedirect === undefined || validAgentRedirect(value.target.agentRedirect)))) fail('target shape')
  for (const key of ['identity', 'qualification', 'restrictions', 'credit', 'routing', 'attempt', 'activation', 'stamps']) if (!isObject(value[key])) fail(key)
  if (errors.length) return { valid: false, errors }
  const { identity, qualification, restrictions, attempt, activation } = value
  if (!['linked', 'task_unreadable', 'unlinked', 'none'].includes(identity.state) || !(identity.taskId === null || token(identity.taskId, 128)) || typeof identity.admissionBound !== 'boolean') fail('identity')
  if (identity.state !== 'linked' && identity.taskId !== null) fail('identity task id without a linked identity')
  if (qualification.reason !== undefined && !['capability_unverified', CONTAINED_ROUTE_UNAVAILABLE].includes(qualification.reason)) fail('qualification reason')
  // L11: the marker only describes the guard's own P17 (a deny); on any other row it would let a deny be applied out of order, so it is not a valid combination.
  if (qualification.reason === CONTAINED_ROUTE_UNAVAILABLE && (value.row !== 'P17' || value.action !== 'deny')) fail('qualification reason is only valid on the converted P17')
  if (!['ok', 'scorer_failed'].includes(qualification.state) || !Array.isArray(qualification.candidates) || !qualification.candidates.every((c: any) => isObject(c) && token(c.provider, 40)) || !strings(qualification.qualified) || !strings(qualification.s5Excluded) || !strings(qualification.eligible)) fail('qualification')
  else {
    if (!subset(qualification.s5Excluded, qualification.qualified) || !subset(qualification.eligible, qualification.qualified)) fail('qualification sets are not subsets of qualified')
    if (qualification.eligible.some((p: string) => qualification.s5Excluded.includes(p))) fail('eligible overlaps S5-excluded')
    if (qualification.state === 'scorer_failed' && (qualification.qualified.length || qualification.eligible.length)) fail('scorer_failed with candidates')
    if (qualification.candidates.map((c: any) => c.provider).sort().join() !== [...qualification.qualified].sort().join()) fail('candidates are not the qualified providers')
    // A consistency check, not a recalculation: the target must be exactly one of the candidates the directive itself lists.
    if (value.target && !qualification.candidates.some((c: any) => c.provider === value.target.provider && c.model === (value.target.model ?? null) && (c.agent ?? null) === (value.target.agent ?? null) && (c.effort ?? null) === (value.target.effort ?? null))) fail('target does not match the directive\'s own candidate')
  }
  if (!['ok', 'unreadable'].includes(restrictions.exhaustionRead) || !Array.isArray(restrictions.confirmed) || !Array.isArray(restrictions.ignored)
    || !restrictions.confirmed.every((r: any) => isObject(r) && token(r.provider, 40) && ['marker', 'cached', 'attempt'].includes(r.source) && typeof r.verified === 'boolean')
    || !restrictions.ignored.every((r: any) => isObject(r) && token(r.provider, 40) && token(r.reason))) fail('restrictions')
  else if (qualification.eligible && restrictions.confirmed.some((r: any) => qualification.eligible.includes(r.provider))) fail('eligible contains a confirmed-exhausted provider')
  if (!(isObject(value.credit) && ['none', 'provisional'].includes(value.credit.selection) && ['none', 'provisional'].includes(value.credit.independence))) fail('credit values')
  if (!(isObject(value.routing) && token(value.routing.ledger, 32) && token(value.routing.trace, 32))) fail('routing')
  if (!ATTEMPT_KINDS.includes(attempt.kind) || typeof attempt.replacementAllowed !== 'boolean') fail('attempt')
  if (activation.state !== 'effective' || !strings(activation.protocolVersions) || !activation.protocolVersions.includes(LAUNCH_DIRECTIVE_V1) || !strings(activation.consumers) || !activation.consumers.includes('hook')) fail('activation')
  const s = value.stamps
  if (s.protocolVersion !== LAUNCH_DIRECTIVE_V1 || !token(s.projectKey, 64) || !Number.isFinite(Date.parse(s.issuedAt)) || !Number.isFinite(Date.parse(s.expiresAt))
    || !(Date.parse(s.expiresAt) > Date.parse(s.issuedAt)) || !(s.sessionId === null || token(s.sessionId)) || !(s.attemptId === null || token(s.attemptId, 64))) fail('stamps')
  if (!token(value.id, 64)) fail('id')
  if (!errors.length && ROW_RULES[value.row] && !ROW_RULES[value.row](value)) fail(`row ${value.row} invariant does not hold`)
  return { valid: errors.length === 0, errors }
}

// ---- Per-session state: binding, single use, cached restrictions -------------------------------------------------------

export type CachedRestriction = { origin: string, projectKey: string, sessionId: string, provider: string, kind: string, confirmedAt: string, expiresAt: string, state: 'confirmed' }
export type SessionState = {
  sessionId: string
  /** The project key the core stamped in the first valid directive of this session; the hook cannot derive it itself. */
  projectKey?: string
  /** The last valid directive: only its id and the expiry the core stamped, never extended by the hook. */
  last?: { id: string, expiresAt: number }
  restrictions: CachedRestriction[]
  /** Task and agent the core classified admission-bound, to the expiry of that directive. It can only restrict (OD-C1), never admit. */
  bound: Map<string, number>
  /** Attempt ids whose directive was already applied: a directive is used exactly once. */
  used: Set<string>
  /** L2 U2: the hand-overs this session stashed (digest -> the launch they belong to). Process memory only: a reload or a new session starts empty, so nothing earlier is bound. */
  handovers: Map<string, Handover>
}
/** A hand-over the hook stashed: bound to the agent type the launch was handed to and single use. `contained` marks the contained P12 transport of a Claude route. */
export type Handover = { provider: string, agentType: string, contained: boolean, used: boolean, pending?: true }
export const newSessionState = (sessionId: string): SessionState => ({ sessionId, restrictions: [], bound: new Map(), used: new Set(), handovers: new Map() })
const MAX_HANDOVERS = 200
export function rememberHandover(state: SessionState, digest: string, handover: Omit<Handover, 'used'>): void {
  state.handovers.set(digest, { ...handover, used: false })
  if (state.handovers.size > MAX_HANDOVERS) state.handovers.delete(state.handovers.keys().next().value as string)
}
/**
 * The unused hand-over of this session that a delegated bridge command presents, held pending (one guard question at a time) until `settleHandover` marks it used or releases it. A digest the session does not know (a reload, a
 * lost context, a forged or copied digest), one already used, one handed to another agent type, or a command that carries more than one recorded digest binds nothing.
 */
export function claimHandover(state: SessionState, command: string, agentType: string | undefined): Handover | undefined {
  const present = [...new Set(command.match(/\b[0-9a-f]{64}\b/g) ?? [])].filter(digest => state.handovers.has(digest))
  if (present.length !== 1 || !agentType) return undefined
  const record = state.handovers.get(present[0])!
  if (record.used || record.pending || record.agentType !== agentType) return undefined
  record.pending = true
  return record
}
/** The core guard answered: consume the hand-over (single use) only when it allowed the exec; otherwise release it so a retry can still bind. */
export function settleHandover(record: Handover, consumed: boolean): void {
  delete record.pending
  if (consumed) record.used = true
}

export type Binding = { sessionId: string, attemptId: string, now: number }

/**
 * Why this directive (or envelope stamp) does not belong to this launch, or undefined when it does. The directive must name the
 * project of this session, this session and this attempt, must not be expired or issued in the future, must not carry a window
 * longer than the core's, and must not have been applied before.
 */
export function bindingError(state: SessionState, stamps: { projectKey?: unknown, sessionId?: unknown, attemptId?: unknown, issuedAt?: unknown, expiresAt?: unknown }, binding: Binding): string | undefined {
  if (stamps.sessionId !== binding.sessionId) return 'directive is for another session'
  if (stamps.attemptId !== binding.attemptId) return 'directive is for another attempt'
  if (state.used.has(binding.attemptId)) return 'directive was already applied'
  // The project key comes from the core (team admission status), never from the first directive seen.
  if (state.projectKey === undefined) return 'the project key is not known, so no directive can be bound to this project'
  if (stamps.projectKey !== state.projectKey) return 'directive is for another project'
  const issued = Date.parse(String(stamps.issuedAt)), expires = Date.parse(String(stamps.expiresAt))
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return 'directive has no usable stamps'
  if (expires - issued > MAX_DIRECTIVE_WINDOW_MS) return 'directive window is longer than the protocol allows'
  if (issued > binding.now) return 'directive is issued in the future'
  if (expires <= binding.now) return 'directive expired'
  return undefined
}

/** Remember a directive that passed validation and binding. The restrictions it lists are the only ones the hook may carry. */
export function learnDirective(state: SessionState, directive: Directive, now: number): void {
  state.last = { id: directive.id, expiresAt: Date.parse(directive.stamps.expiresAt) }
  const fresh: CachedRestriction[] = []
  for (const r of directive.restrictions.confirmed) {
    const expires = r.expiresAt ? Date.parse(r.expiresAt) : NaN
    // Only a restriction the core itself read from a marker, with the core's own expiry, is worth carrying. The hook never sets or extends it.
    if (r.source !== 'marker' || !r.verified || !Number.isFinite(expires) || expires <= now || expires > now + MAX_RESTRICTION_WINDOW_MS) continue
    fresh.push({ origin: directive.id, projectKey: directive.stamps.projectKey, sessionId: String(directive.stamps.sessionId), provider: r.provider, kind: 'confirmed_exhaustion', confirmedAt: directive.stamps.issuedAt, expiresAt: r.expiresAt as string, state: 'confirmed' })
  }
  // A readable source replaces the cache; an unreadable one keeps what is still current and adds nothing it cannot see.
  state.restrictions = directive.restrictions.exhaustionRead === 'ok' ? fresh : [...pruneRestrictions(state, now), ...fresh.filter(f => !state.restrictions.some(old => old.provider === f.provider && old.expiresAt === f.expiresAt))]
}

const pruneRestrictions = (state: SessionState, now: number) => state.restrictions.filter(r => Date.parse(r.expiresAt) > now)

/** Remember (or forget) that the core classified this task and agent admission-bound. The expiry is the core's, never extended. */
export function rememberAdmission(state: SessionState, key: string | undefined, directive: Directive): void {
  if (!key) return
  if (!directive.identity.admissionBound) { state.bound.delete(key); return }
  state.bound.set(key, Date.parse(directive.stamps.expiresAt))
  if (state.bound.size > 64) state.bound.delete(state.bound.keys().next().value as string)
}
export const admissionRemembered = (state: SessionState, key: string | undefined, now: number) => !!key && (state.bound.get(key) ?? 0) > now

/** The project key out of a negotiated `team admission status` reply, or undefined. */
export function projectKeyFromStatus(reply: Reply | undefined): string | undefined {
  if (!reply || reply.timedOut || reply.exitCode !== 0) return undefined
  try { const value = JSON.parse(String(reply.stdout).trim()); return value?.schema === ADMISSION_STATE_V1 && token(value.projectKey, 64) ? value.projectKey : undefined } catch { return undefined }
}
/** A reply that claims to be a directive: the only kind that needs the project key before it can be accepted. */
export function claimsDirective(reply: Reply | undefined): boolean {
  if (!reply || reply.timedOut || reply.exitCode !== 0) return false
  try { return JSON.parse(String(reply.stdout).trim())?.schema === LAUNCH_DIRECTIVE_V1 } catch { return false }
}

/** The cached restrictions still current for this project and session. A re-read never renews them: expiresAt stays the core's value. */
export function cachedRestrictions(state: SessionState, now: number): CachedRestriction[] {
  return pruneRestrictions(state, now).filter(r => r.sessionId === state.sessionId && r.projectKey === state.projectKey).slice(0, 16)
}
/** K of stage 2: the original provider has a known confirmed restriction, from the cache of this project and session. */
export const restrictionKnown = (state: SessionState, provider: string | undefined, now: number) => !!provider && cachedRestrictions(state, now).some(r => r.provider === provider)
/** The cached last valid directive is valid and current: bound to this session and project, before the expiresAt the core stamped. */
export const cachedDirectiveCurrent = (state: SessionState, now: number) => !!state.last && !!state.projectKey && state.last.expiresAt > now

/**
 * M2 T4 (cold read): the wait one route read may take. `timeoutMs` is the process timeout, `boundMs` the hook-side bound over it (a transport that does not settle its own timeout).
 * The first read of a session has no valid directive learned yet and runs in a cold core (module graph, official composition), where two seconds is not enough: a legitimate launch
 * (a plugin agent such as codex:codex-rescue, a hand-built team-* agent) was then closed with X7 for being first and admitted only on a retry. It gets a longer, bounded budget;
 * every later read keeps the two seconds. Only the wait changes: a read that still does not answer is a transport_error, which no row ever admits.
 */
export const ROUTE_READ_WARM = Object.freeze({ timeoutMs: 2000, boundMs: 2000 })
export const ROUTE_READ_COLD = Object.freeze({ timeoutMs: 5000, boundMs: 5500 })
export const routeReadBudget = (state: SessionState): { timeoutMs: number, boundMs: number } => ({ ...(state.last ? ROUTE_READ_WARM : ROUTE_READ_COLD) })

// ---- Channel states H1 to H7 --------------------------------------------------------------------------------------------

export type ChannelState = 'transport_error' | 'malformed' | 'protocol_unsupported' | 'negotiation_incomplete' | 'envelope_corrupt' | 'envelope_inactive' | 'valid_directive'
export type Reply = { exitCode?: number | null, stdout?: string, stderr?: string, timedOut?: boolean }
export type Classified = { state: Exclude<ChannelState, 'valid_directive'>, detail: string } | { state: 'valid_directive', directive: Directive }

/**
 * Classify one reply once, first match wins (H1 to H7). `reply` is undefined when the process could not be run at all.
 * A directive that fails the schema, the matrix, or its binding is `malformed`: treated exactly as no directive.
 */
export function classifyReply(reply: Reply | undefined, state: SessionState, binding: Binding, offered: string[], gentleActor = false): Classified {
  if (!reply || reply.timedOut) return { state: 'transport_error', detail: reply?.timedOut ? 'route timed out' : 'route could not be started' }
  if (!Number.isInteger(reply.exitCode)) return { state: 'transport_error', detail: 'route process did not report an exit code' }
  const text = `${reply.stdout ?? ''}\n${reply.stderr ?? ''}`
  if (reply.exitCode !== 0 && /Unknown option/.test(text)) return { state: 'protocol_unsupported', detail: 'the core does not know the negotiation flags' }
  if (reply.exitCode !== 0) return { state: 'transport_error', detail: `route exited ${reply.exitCode}` }
  if (typeof reply.stdout !== 'string' || !reply.stdout.trim()) return { state: 'malformed', detail: 'route printed nothing' }
  let value: any
  try { value = JSON.parse(String(reply.stdout).trim()) } catch { return { state: 'malformed', detail: 'route output is not JSON' } }
  if (!isObject(value)) return { state: 'malformed', detail: 'route output is not an object' }
  if (value.schema === LAUNCH_ENVELOPE_V1) {
    if (value.state === 'protocol_unsupported') return { state: 'protocol_unsupported', detail: 'the core does not support the offered protocol' }
    if (!['contract_inactive', 'contract_corrupt'].includes(value.state)) return { state: 'malformed', detail: 'unknown envelope state' }
    if (value.protocolVersion !== LAUNCH_DIRECTIVE_V1 || !offered.includes(value.protocolVersion)) return { state: 'negotiation_incomplete', detail: 'the envelope names no negotiated protocol version' }
    // An envelope answering another session or attempt authorizes nothing, not even a return to legacy.
    if (value.sessionId !== binding.sessionId || value.attemptId !== binding.attemptId) return { state: 'malformed', detail: 'envelope is for another session or attempt' }
    return value.state === 'contract_corrupt' ? { state: 'envelope_corrupt', detail: 'the core reports a corrupt contract' } : { state: 'envelope_inactive', detail: 'the core reports the contract inactive' }
  }
  if (value.schema !== LAUNCH_DIRECTIVE_V1) return { state: 'malformed', detail: 'route output has no negotiated schema' }
  const checked = validateDirective(value)
  if (!checked.valid) return { state: 'malformed', detail: `invalid directive: ${checked.errors[0]}` }
  const directive = value as Directive
  const unbound = bindingError(state, directive.stamps, binding)
  if (unbound) return { state: 'malformed', detail: unbound }
  // Rule A: a gentle-ai actor is never rewritten, so a redirect for one is not a combination the hook can apply.
  if (gentleActor && directive.action === 'redirect') return { state: 'malformed', detail: 'a redirect for a gentle-ai actor is not applicable' }
  return { state: 'valid_directive', directive }
}

// ---- Stage 1 (local effective state) and stage 2 (transport rows) -------------------------------------------------------

export type FileState = 'absent' | 'corrupt' | 'disabled' | 'enabled_effective' | 'enabled_not_effective'
export type Stage1 = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7'

/** First match wins. Corrupt is never disabled: S2 precedes S3 and a disabled file with an envelope_corrupt channel is S2. */
export function stage1(channel: ChannelState, file: FileState, cachedCurrent: boolean): Stage1 {
  if (file === 'disabled' && channel !== 'envelope_corrupt') return 'S1'
  if (channel === 'envelope_corrupt' || file === 'corrupt') return 'S2'
  if (file === 'enabled_effective') return 'S3'
  if (file === 'enabled_not_effective') return cachedCurrent ? 'S4' : 'S5'
  return cachedCurrent ? 'S6' : 'S7'
}

// 'XS' is the one row added by the known-reviewer snapshot (S114): a conservative denial of a known Reviewer, only while the core is unreachable.
export type Transport = { row: 'X1' | 'X2' | 'X3' | 'X4' | 'X5' | 'X6' | 'X7' | 'XS', action: 'keep' | 'deny', code?: string, detail: string }

/**
 * L1: the transports that run a role under OS containment are the kairo-* wrappers (kairo-claude runs `kairo team exec` under srt). A native Claude
 * subagent is every other Agent launch that is not a gentle-ai actor (a team-*-codex agent is a Claude subagent that shells out to Codex: it is
 * native too). Offline the hook cannot prove it keeps the restrictions of its role, so with no directive it is never launched on the strength of
 * "nothing restricts it".
 */
export const WRAPPER_NAME = /^kairo-(claude|codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/
export const isNativeClaudeSubagent = (name: string | undefined, gentle: boolean): boolean =>
  typeof name === 'string' && name.length > 0 && !gentle && !WRAPPER_NAME.test(name)

/** TR is a task-marked reviewer by the facts the hook has; K is a known confirmed restriction on the original provider; N is a native Claude subagent. First match wins. */
export function stage2(state: Stage1, tr: boolean, k: boolean, native = false, nativeClosedLater = false): Transport {
  // L7 (F2): X1 is the legacy route for a wrapper or a gentle-ai actor. A native Claude subagent never reaches it: with no valid directive (a failed channel next
  // to a disabled contract) it falls through to the closed X7 below, because only a valid contract_inactive envelope is a legitimate legacy route for it.
  if (state === 'S1' && !native) return { row: 'X1', action: 'keep', detail: 'the contract is disabled: legacy launch' }
  if (tr && state === 'S3') return { row: 'X2', action: 'deny', code: 'ADMISSION_UNAVAILABLE', detail: 'admission is active but the Router gave no decision for this launch; it was not evaluated' }
  if (tr && state === 'S2') return { row: 'X3', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'the admission contract is corrupt or unreadable; this launch was not evaluated' }
  if (tr && state === 'S6') return { row: 'X4', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'admission was active recently but its state cannot be read now; this launch was not evaluated' }
  if (tr && state === 'S4') return { row: 'X5', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'admission evidence conflicts (recent active directive, contract not effective); this launch was not evaluated' }
  if (k) return { row: 'X6', action: 'deny', code: 'WAIT_FOR_AVAILABLE_PROVIDER', detail: 'the original provider has a confirmed restriction and the Router gave no decision; waiting' }
  if (native) return { row: 'X7', action: 'deny', code: 'CONTAINMENT_UNVERIFIED', detail: 'no valid directive: this native Claude subagent cannot be shown to keep the restrictions of its role (write containment, independence, permissions), and a missing, invalid or stale snapshot never authorizes it. Nothing was launched. Fix: launch it through its kairo-* wrapper (kairo-claude runs `kairo team exec` under srt), or restore the Kairo core (run `kairo doctor`) and retry' }
  // S12 (supersedes MA2 F5): no launch is authorized by a scope that cannot be resolved. A contract that is corrupt or unreadable (S2), effective (S3) or recently
  // effective (S4, S6) with no decision of the Router is INDETERMINATE for a kairo-* wrapper and a gentle-ai actor too (a native Claude subagent was already denied above, and a
  // task-marked reviewer by X2 to X5), and is denied; the degraded X7 keep is retired for them. Only a disabled contract (S1, X1) or one that is not effective at all (S5, S7:
  // the X7 keep below) is evidence that the launch is outside the governed scope. `nativeClosedLater`: the caller knows the launch is a native Claude subagent and closes it
  // with the X7 deny itself (it adds the channel detail and the snapshot coverage), so these rows are not applied to it here.
  if (!nativeClosedLater && state === 'S2') return { row: 'X3', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'the admission contract is corrupt or unreadable, so the scope of this launch cannot be resolved; it was not evaluated. Fix: run `kairo team admission status --json` to see why, repair or disable the contract (`kairo team admission disable`), then relaunch' }
  if (!nativeClosedLater && state === 'S3') return { row: 'X2', action: 'deny', code: 'ADMISSION_UNAVAILABLE', detail: 'admission is active but the Router gave no decision for this launch, so its scope cannot be resolved; it was not evaluated. Fix: relaunch once the Router answers' }
  if (!nativeClosedLater && state === 'S6') return { row: 'X4', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'admission was active recently but its state cannot be read now, so the scope of this launch cannot be resolved; it was not evaluated. Fix: relaunch once the Router answers' }
  if (!nativeClosedLater && state === 'S4') return { row: 'X5', action: 'deny', code: 'ADMISSION_STATE_UNKNOWN', detail: 'admission evidence conflicts (recent active directive, contract not effective), so the scope of this launch cannot be resolved; it was not evaluated. Fix: relaunch once the Router answers' }
  return { row: 'X7', action: 'keep', detail: 'no valid directive and nothing restricts this launch: launched unchanged, no credit' }
}

/** True when the core answered the status query at all (a well-formed status object), whatever state it reported. False means unreachable. */
export function statusAnswered(reply: Reply | undefined): boolean {
  if (!reply || reply.timedOut || reply.exitCode !== 0) return false
  try { const value = JSON.parse(String(reply.stdout).trim()); return isObject(value) && value.action === 'status' } catch { return false }
}

/** Map `kairo team admission status --json [--launch-protocol V]` to a file state. A failed query is corrupt: never disabled, never absent. */
export function fileStateFromStatus(reply: Reply | undefined, negotiatedStatus: boolean): FileState {
  if (!reply || reply.timedOut || reply.exitCode !== 0) return 'corrupt'
  let value: any
  try { value = JSON.parse(String(reply.stdout).trim()) } catch { return 'corrupt' }
  if (!isObject(value) || value.action !== 'status') return 'corrupt'
  if (value.state === 'invalid') return 'corrupt'
  if (value.state === 'inactive') return value.reason === 'absent' ? 'absent' : value.reason === 'disabled' ? 'disabled' : 'corrupt'
  if (value.state !== 'active') return 'corrupt'
  // The plain status (an older core) never shows an activation record, so an enabled file there is configured, not effective.
  if (!negotiatedStatus || value.schema !== ADMISSION_STATE_V1) return 'enabled_not_effective'
  return value.effective === true && isObject(value.activation) && strings(value.activation.protocolVersions) && value.activation.protocolVersions.includes(LAUNCH_DIRECTIVE_V1)
    && strings(value.activation.consumers) && value.activation.consumers.includes('hook') ? 'enabled_effective' : 'enabled_not_effective'
}

// ---- The single applicator ----------------------------------------------------------------------------------------------

export type Applied<I> =
  | { action: 'deny', code: string, text: string }
  | { action: 'keep', input: I }
  | { action: 'redirect', input: I, target: Target }

const denyWords: Record<string, string> = {
  WAIT_FOR_AVAILABLE_PROVIDER: 'no eligible provider is available now; the launch waits',
  WAIT_FOR_INDEPENDENT_REVIEW: 'no provider is independent of the task\'s authors; the review waits',
  ADMISSION_UNAVAILABLE: 'this launch cannot be admitted for its task without a current decision',
  MODEL_UNREPRESENTABLE: 'the requested model cannot be mapped to a qualified candidate',
  ELIGIBILITY_FAILURE: 'eligibility could not be evaluated',
}
/** NO_AUTHORIZED_ROUTE (P17): the task requires governance and the agent has no route in the approved team (or no team is approved, or the official default team has no launchable seat for the role, or the launch names a non-Claude model outside the official seat's pool). It names the agent and the command that resolves it. */
const noAuthorizedRoute = (agent: unknown) => `${typeof agent === 'string' && agent ? `agent "${agent}"` : 'this agent'} has no authorized route in the approved team (unknown agent, or a role without a route, or no approved team, or a role the official default team has no launchable seat for, or a non-Claude model outside the official seat's pool); run \`kairo team show\` to see the team in effect and each role's route`

/**
 * The only function that changes a launch from a directive, for every attempt kind. deny denies; keep returns the input
 * unchanged; redirect rewrites it through `rewrite`, which must realize EXACTLY the target provider and model or return
 * undefined, in which case the launch waits (denied with the reason) and no other model runs for convenience.
 * It holds no provider, score, exclusion or exhaustion logic.
 */
export function applyDirective<I>(directive: Directive, launchInput: I, rewrite: (target: Target) => I | undefined): Applied<I> {
  if (directive.action === 'deny') {
    const words = directive.reasonCode === 'NO_AUTHORIZED_ROUTE' ? noAuthorizedRoute((launchInput as { subagent_type?: unknown } | undefined)?.subagent_type) : denyWords[directive.reasonCode]
    return { action: 'deny', code: directive.reasonCode, text: `Kairo admission denied this launch (${directive.reasonCode}, ${directive.row}): ${words ?? 'denied by the Router'}` }
  }
  if (directive.action === 'keep') return { action: 'keep', input: launchInput }
  const target = directive.target as Target
  const rewritten = rewrite(target)
  if (rewritten === undefined) {
    return { action: 'deny', code: 'TARGET_UNREPRESENTABLE', text: `Kairo could not launch the routed target ${target.provider}/${target.model ?? 'unknown'} exactly (${directive.row}); it waits and no other model was substituted` }
  }
  return { action: 'redirect', input: rewritten, target }
}

/** The text of a transport-row denial. It never claims the core evaluated the task. */
export const transportDenial = (t: Transport) => `Kairo admission denied this launch (${t.code}, ${t.row}): ${t.detail}`

/** The extra matrix rows this hook can apply, declared in every launch's facts. A core that does not know the field ignores it. */
export const HOOK_ROWS = ['P12u']

/**
 * M2 S4 (E2): the role a prompt claims with an exact `Kairo-Role: ROLE` line (the same one-line, one-distinct-value rule as the `Kairo-Task-Id` marker). The name is an unauthenticated claim:
 * the core resolves it against the role registry and judges it like the role's own agent would be; a transport wrapper has no other way to name its role.
 */
export function roleMarker(prompt: string | undefined): string | undefined {
  const markers = new Set([...(prompt ?? '').matchAll(/^Kairo-Role: ([^\r\n]+?)[ \t]*\r?$/gm)].map(match => match[1]))
  return markers.size === 1 ? [...markers][0] : undefined
}

/** Facts the hook declares to the core. It declares facts and never conclusions. `prompt` is read only for a transport wrapper of a linked task, for its role line. */
export function launchFacts(input: { agent: string, originalProvider: string, model?: string, sessionId: string, attemptId: string, taskId?: string, prompt?: string,
  attemptKind: 'initial' | 'handover' | 'fallback' | 'retry', handover?: { priorProvider: string, priorModel?: string, failureCategory: string, attempt: number, budget: number }, cached: CachedRestriction[] }) {
  const role = input.taskId !== undefined && TRANSPORT_AGENT_NAME.test(input.agent) ? roleMarker(input.prompt) : undefined
  return {
    agent: input.agent, ...(role ? { role } : {}), rows: HOOK_ROWS, originalProvider: input.originalProvider, ...(input.model ? { model: input.model } : {}), sessionId: input.sessionId, attemptId: input.attemptId,
    ...(input.taskId !== undefined ? { task: { id: input.taskId } } : {}), attemptKind: input.attemptKind,
    ...(input.handover ? { handover: input.handover } : {}), ...(input.cached.length ? { cachedRestrictions: input.cached } : {}),
  }
}

// ---- L2 U1: what an agent definition would really dispatch (mirror of agentDefinitionDispatch and dispatchMismatch of src/global/team/model-identity.js; parity-tested) ----
export type Dispatch = { kind: 'native' | 'transport' | 'unrecognized-transport' | 'provider-cli' | 'unreadable', provider?: string, model?: string | null, effort?: string | null }
export const TRANSPORT_AGENT_NAME = /^kairo-(claude|codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/
const PROVIDER_CLIS: ReadonlyArray<[string, string]> = [['codex', 'codex\\s+exec\\b'], ['opencode', 'opencode\\s+run\\b'], ['cursor', 'cursor-agent\\b'], ['gemini', 'gemini\\s+(?:-p|--prompt)\\b']]
const EFFORT_FLAG = /model_reasoning_effort[ \t]*=[ \t]*["']?([a-z][a-z0-9_-]*)|(?:^|\s)--effort[ \t=]+["']?([a-z][a-z0-9_-]*)/
export function agentDefinitionDispatch(name: string | undefined, text: string | undefined): Dispatch {
  const transport = TRANSPORT_AGENT_NAME.exec(typeof name === 'string' ? name : '')
  if (typeof text !== 'string') return { kind: 'unreadable', ...(transport ? { provider: transport[1] } : {}) }
  const joined = text.replace(/\\\r?\n[ \t]*/g, ' ')
  if (transport) {
    const owned = joined.includes(`kairo-role: v1 host=claude-code role=${name}`) && new RegExp(`\\bteam exec --provider ${transport[1]}\\b`).test(joined)
    return { kind: owned ? 'transport' : 'unrecognized-transport', provider: transport[1] }
  }
  const execs = /\bteam exec --provider ([a-z][a-z0-9-]*)/.exec(joined)
  if (execs) return { kind: 'unrecognized-transport', provider: execs[1] }
  for (const [provider, cli] of PROVIDER_CLIS) {
    if (!new RegExp(cli).test(joined)) continue
    const model = new RegExp(`${cli}[^\\n]*?(?:^|\\s)(?:-m|--model)[ \\t=]+["'\`]?([^\\s"'\`]+)`, 'm').exec(joined)?.[1] ?? null
    const effort = EFFORT_FLAG.exec(joined)
    return { kind: 'provider-cli', provider, model, effort: effort?.[1] ?? effort?.[2] ?? null }
  }
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  return { kind: 'native', provider: 'claude', model: /^model:[ \t]*(\S+)[ \t]*$/m.exec(head)?.[1] ?? null }
}
export function dispatchMismatch(route: { provider?: string, model?: string | null }, name: string, dispatch: Dispatch): string | null {
  const provider = typeof route?.provider === 'string' ? route.provider : null, model = typeof route?.model === 'string' ? route.model : null
  if (!provider) return null
  switch (dispatch.kind) {
    case 'transport': return dispatch.provider === provider ? null : `${name} is the ${dispatch.provider} transport, not a way to run ${provider}`
    case 'unrecognized-transport': return `the definition of ${name} is not the Kairo transport for ${dispatch.provider ?? 'a provider'}; a copy or edit of a wrapper is not a recognized transport`
    case 'provider-cli':
      if (dispatch.provider !== provider) return `${name} runs ${dispatch.provider} (${dispatch.model ?? 'a model of its own'}${dispatch.effort ? `, effort ${dispatch.effort}` : ''}), not ${provider}`
      if (!dispatch.model) return `${name} runs ${provider} with a model its definition does not name, so the authorized model ${model ?? ''} cannot be confirmed`
      return model && dispatch.model !== model ? `${name} runs ${provider}/${dispatch.model}${dispatch.effort ? ` at effort ${dispatch.effort}` : ''}, not the authorized ${model}` : null
    case 'native': return provider === 'claude' ? null : `${name} is a Claude-native agent, not a way to run ${provider}`
    // dispatchMismatch compares what a READABLE definition dispatches; an unreadable one is judged by launchConformance (a governed launch with no trusted identity is denied there).
    case 'unreadable': return null
    default: return null
  }
}

// ---- S10: launch scope and dispatch conformance -------------------------------------------------------------------------------------------------------------
export type Scope = { scope: 'governed' | 'ungoverned' | 'indeterminate', reasonCode: string, proof?: string }
export function launchScope({ decided = false, governedParent = false, outOfScope = null }: { decided?: unknown, governedParent?: unknown, outOfScope?: unknown } = {}): Scope {
  if (decided === true) return { scope: 'governed', reasonCode: 'SCOPE_ROUTE_DECIDED' }
  if (governedParent === true) return { scope: 'governed', reasonCode: 'SCOPE_GOVERNED_PARENT' }
  if (typeof outOfScope === 'string' && outOfScope) return { scope: 'ungoverned', reasonCode: 'SCOPE_OUT_OF_SCOPE_PROVEN', proof: outOfScope }
  return { scope: 'indeterminate', reasonCode: 'SCOPE_INDETERMINATE' }
}
export type Conformance = { allow: boolean, code: string, reason?: string, credit?: 'none' }
export function launchConformance({ scope, route, name, dispatch, trustedIdentity = null }: { scope: Scope, route: { provider?: string, model?: string | null }, name: string, dispatch: Dispatch, trustedIdentity?: string | null }): Conformance {
  const provider = typeof route?.provider === 'string' ? route.provider : null, model = typeof route?.model === 'string' ? route.model : null
  if (scope?.scope === 'ungoverned') return { allow: true, code: scope.reasonCode, credit: 'none' }
  if (scope?.scope !== 'governed') return { allow: false, code: 'SCOPE_INDETERMINATE', reason: `the scope of the launch of ${name} cannot be established, so it is denied inside the controlled surface` }
  // A hook-composed bridge carries the decided route into the bound hand-over. Definition prose is not dispatch evidence.
  if (trustedIdentity === 'composed_transport') {
    const bridge = TRANSPORT_AGENT_NAME.exec(name)?.[1]
    return bridge && bridge === provider && model
      ? { allow: true, code: scope.reasonCode }
      : { allow: false, code: 'AGENT_DISPATCH_MISMATCH', reason: `${name} is not a way to run ${provider}/${model}` }
  }
  const why = dispatchMismatch(route, name, dispatch)
  if (why) return { allow: false, code: 'AGENT_DISPATCH_MISMATCH', reason: why }
  if (provider && dispatch?.kind === 'unreadable' && !trustedIdentity) {
    return { allow: false, code: 'AGENT_DISPATCH_UNVERIFIABLE', reason: `the definition of ${name} cannot be read and no trusted identity establishes what it dispatches, so the authorized ${provider}/${model ?? ''} cannot be confirmed` }
  }
  return { allow: true, code: scope.reasonCode }
}
