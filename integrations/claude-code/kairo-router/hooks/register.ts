import type { Register, EngineInterface } from 'claude-code'
import { PANE, registerPane, setPane } from './pane'
import { COVERAGE_INCOMPLETE, judgeSnapshot, snapshotPath } from './reviewer-snapshot'
import { LAUNCH_DIRECTIVE_V1, CONTAINED_ROUTE_UNAVAILABLE, TASK_RESULT, TRANSPORT_AGENT_NAME, agentDefinitionDispatch, launchConformance, launchScope, routeLine, splitBridgePrompt, withTaskHandover, bridgeMetadata, isNativeClaudeSubagent, admissionRemembered, applyDirective, cachedDirectiveCurrent, claimsDirective, projectKeyFromStatus, rememberAdmission, cachedRestrictions, classifyReply, fileStateFromStatus, launchFacts, learnDirective, newSessionState, restrictionKnown, routeReadBudget, stage1, stage2, statusAnswered, transportDenial, rememberHandover, claimHandover, settleHandover, type Handover } from './launch-protocol'
import type { Classified, Directive, Reply, SessionState, Target } from './launch-protocol'

type Route = { agentRedirect?: { state?: string, code?: string, from?: string, transport?: string, reason?: string, note?: string }, containment?: string | null, launchTransport?: string | null, launchTransportRefusal?: string, effort?: string, forwardRole?: string, excludedProviders?: string[], exhaustedProviders?: string[], admissionContract?: string, taskId?: string, priceBandExclusions?: Array<{ provider: string, modelId: string }>, role?: string, decision: string, provider: string, targetAgent?: string, targetModel: string, displayName?: string, distribution?: { targets?: Record<string, number>, deficits?: Record<string, number>, excludedForPressure?: string[] }, admission?: { candidates?: Array<{ provider?: string, modelId?: string, admitted?: boolean }> } }

type ProviderPacing = { tier: string | null, expectedDeadTimeMs: number | null, windows: Array<{ name?: string, remainingPercent?: number, resetsAt?: string | null, tier?: string, expectedDeadTimeMs?: number }> }
type Pacing = { stale?: boolean, generatedAt?: string, quotaObservedAt?: string | null, providers: Record<string, ProviderPacing>, preferredProvider?: string | null, nextWriter: string | null, writerCounts?: { claude: number, codex: number } }
const gentleActors = new Set(['review-risk', 'review-resilience', 'review-readability', 'review-reliability', 'review-refuter', 'jd-judge-a', 'jd-judge-b', 'jd-fix-agent'])
const constrained = (p?: ProviderPacing) => p?.tier === 'CONSERVE' || p?.tier === 'CRITICAL'
/** The model an agent definition runs: the `codex exec -m` worker for Codex-backed agents, else the frontmatter model. */
export function modelFromAgentDefinition(text: string, codexBacked: boolean): string | undefined {
  if (codexBacked) {
    // Shell line continuations belong to one command; a Codex agent never reports its Claude transport model.
    const joined = text.replace(/\\\r?\n[ \t]*/g, ' ')
    return /codex\s+exec\b[^\n]*?(?:^|\s)(?:-m|--model)[ \t=]+["'`]?([^\s"'`]+)/m.exec(joined)?.[1]
  }
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  return head ? /^model:[ \t]*(\S+)[ \t]*$/m.exec(head)?.[1] : undefined
}
const vendor = (name: string) => name.endsWith('-codex') ? 'codex' : 'claude'
/** The task id an exact `Kairo-Task-Id: ID` prompt line carries; distinct markers are one invalid id. The core validates it. */
function taskMarker(prompt: string | undefined): string | undefined {
  const markers = new Set([...(prompt ?? '').matchAll(/^Kairo-Task-Id: ([^\s]+)\r?$/gm)].map(match => match[1]))
  return markers.size > 1 ? 'invalid:multiple-task-markers' : markers.values().next().value
}
/** The provider an agent launch reaches when nothing rewrites it: a transport wrapper names its own provider, any other agent its vendor. */
const agentProvider = (name: string | undefined) => /^kairo-(claude|codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/.exec(name ?? '')?.[1] ?? vendor(name ?? '')
/**
 * How long a route response keeps a linked Reviewer's admission state usable when a later route read fails (S100).
 * Short on purpose: the state is hook memory of one response, never authority beyond a retry of the same launch.
 */
export const ADMISSION_STATE_TTL_MS = 120_000

// A provider failure that says nothing about the task itself: server, connection or gateway errors.
const providerErrorPattern = /UnknownError|Unexpected server error|Internal server error|overloaded_error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|connection (?:error|refused|reset|closed)|service unavailable|bad gateway|gateway timeout/i
function providerErrorReason(result: unknown, failed: boolean): string | undefined {
  const text = resultText(result)
  // A plain mention inside a successful report is task content, not a provider failure.
  if (!providerErrorPattern.test(text) || !(failed || /"type"\s*:\s*"error"/.test(text))) return undefined
  return `provider error: ${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`
}

/**
 * The Agent tool accepts only the aliases sonnet, opus, haiku and fable for `model`, never a full Claude id.
 * An alias cannot pin an exact version: claude-haiku-4-5-20251001 runs as plain haiku.
 * Returns undefined when the id matches no alias.
 */
export function claudeModelAlias(modelId: string): 'sonnet' | 'opus' | 'haiku' | 'fable' | undefined {
  return (['sonnet', 'opus', 'haiku', 'fable'] as const).find(alias => modelId.toLowerCase().includes(alias))
}

/** Whether the orchestrator's explicit Claude model is qualified for the role per the route's own candidate pool. undefined means the route gives no proof either way. */
export function explicitModelVerdict(model: string, route: Route): { keep: true } | { keep: false, why: string, reason?: 'price-band' | 'excluded-provider' } | undefined {
  const wanted = model.toLowerCase()
  const matches = (id: string) => id.toLowerCase().includes(wanted) || wanted.includes(id.toLowerCase())
  // Per-task admission (S100): a model of an excluded provider is never kept, so an explicit model cannot skip an exclusion
  // that applies to this launch. Only Claude models reach this guard, so only a Claude exclusion matters.
  if (route.excludedProviders?.includes('claude')) {
    return { keep: false, reason: 'excluded-provider', why: `explicit model ${model} is not eligible for this task: claude wrote for it and cannot review it independently; using the routed model ${route.targetModel}` }
  }
  // A provider the Router confirmed exhausted (only listed under an active contract) is not an explicit model's to take either.
  if (route.exhaustedProviders?.includes('claude')) {
    return { keep: false, reason: 'excluded-provider', why: `explicit model ${model} is not eligible now: the Router confirmed claude exhausted; using the routed model ${route.targetModel}` }
  }
  // Kairo classifies these against the full catalog with roleAllowsPriceBand.
  // A manual launch override cannot undo that role policy, even with quota left.
  if (route.priceBandExclusions?.some(row => row.provider === 'claude' && matches(row.modelId))) {
    return { keep: false, reason: 'price-band', why: `explicit model ${model} excluded: build roles exclude the provider's demanding price band; using routed model ${route.targetModel}` }
  }
  if (route.provider === 'claude' && matches(route.targetModel)) return { keep: true }
  // An explicit model is the orchestrator's decision: only a quota rejection (not admitted) overrides it.
  const rows = (route.admission?.candidates ?? []).filter(row => row.provider === 'claude' && typeof row.modelId === 'string' && matches(row.modelId))
  if (rows.length && rows.every(row => row.admitted === false)) return { keep: false, why: `explicit model ${model} is not admitted now (claude quota)` }
  const claudeIds = Object.keys(route.distribution?.targets ?? {}).filter(key => key.startsWith('claude/')).map(key => key.slice('claude/'.length))
  const matching = claudeIds.filter(matches)
  const pressured = new Set(route.distribution?.excludedForPressure ?? [])
  if (matching.length && matching.every(id => pressured.has(`claude/${id}`))) return { keep: false, why: `explicit model ${model} is not eligible now (claude quota pressure)` }
  return { keep: true }
}

/** Pacing may reduce Claude effort, but only Kairo chooses the provider. */
export function decidePacingRewrite(e: { subagent_type?: string, prompt?: string, model?: string }, pacing?: Pacing): { model?: string } {
  if (!pacing || !e.subagent_type || gentleActors.has(e.subagent_type)) return {}
  return vendor(e.subagent_type) === 'claude' && constrained(pacing.providers.claude) && /opus/i.test(e.model ?? '') ? { model: 'sonnet' } : {}
}

const orchestratorWriteDeny = 'The orchestrator does not write files. Delegate the write to the role that owns it (Backend Builder, Tester, Documenter, DevOps) with the Agent tool.'

const orchestratorDeliveryDeny = 'The orchestrator does not deliver. Delegate push, PR and release work to the Deliverer role with the Agent tool.'

const orchestratorAdmissionDeny = 'The orchestrator does not change the admission contract. Ask the user to run kairo team admission enable or disable in their own terminal.'

/**
 * The admission guard reads the command text (heredoc bodies removed), never the wrapper chain: options such as `env -u X` or
 * `nice -n 5` cannot hide the tokens, which are also found inside quotes passed to a shell. A commit message or an echo that
 * quotes `team admission enable|disable` is denied too; that is accepted. `status` is not matched.
 */
const admissionTokens = /\bteam\s+admission\s+(?:enable|disable)\b/

// Heredoc bodies are data for the simple-command scanner, not shell syntax.
function withoutHeredocs(command: string): string {
  const lines = command.replace(/\\\r?\n/g, '').split('\n')
  const kept: string[] = []
  for (let n = 0; n < lines.length; n++) {
    kept.push(lines[n])
    const open = [...lines[n].matchAll(/<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g)]
    for (const match of open) {
      const delimiter = match[2] ?? match[3] ?? match[4]
      let end = n + 1
      while (end < lines.length && (match[1] ? lines[end].trim() : lines[end]) !== delimiter) end++
      if (end < lines.length) {
        // Anything after the terminator line (for example `)"`) stays shell text.
        n = end
      } else n = lines.length
    }
  }
  return kept.join('\n')
}
const shellTokens = (text: string) => text.match(/(?:[^\s"'<>|;&()]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+|&?>>?|<>|<<-?|[|;&()\n]/g) ?? []
const word = (token: string) => token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single, double) => single ?? double)
function simpleCommands(tokens: string[]): string[][] {
  const segments: string[][] = [[]]
  for (const token of tokens) {
    if (/^[|;&()\n]$/.test(token)) segments.push([])
    else segments[segments.length - 1].push(token)
  }
  return segments
}

/** Recognize common shell writes and delivery commands, not arbitrary program side effects or a shell sandbox. */
function bashMatchesGuard(command: string, guard: 'write' | 'delivery' | 'admission'): boolean {
  const text = withoutHeredocs(command)
  // Quote characters and backslashes are deleted so concatenations such as te'am' or dis"able" still read as the tokens.
  // Variable expansion and encoded commands are deliberately not parsed: this is an operational control (S100).
  if (guard === 'admission') return admissionTokens.test(text.replace(/['"\\]/g, '').replace(/\s+/g, ' '))
  const tokens = shellTokens(text)
  const scratch = (path: string) => {
    if (!path.startsWith('/') || /[$`\\]/.test(path)) return false
    const parts: string[] = []
    for (const part of path.split('/')) {
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    const normalized = '/' + parts.join('/')
    return normalized === '/dev/null' || normalized.startsWith('/tmp/') || normalized.startsWith('/private/tmp/')
  }
  for (let i = 0; i < tokens.length; i++) {
    if (guard === 'write' && /^(?:&?>>?|<>)$/.test(tokens[i])) {
      // File descriptor duplication (2>&1) is not a path write.
      if (tokens[i + 1] === '&' && /^(?:\d+|-)$/.test(tokens[i + 2] ?? '')) continue
      if (!scratch(word(tokens[i + 1] ?? ''))) return true
    }
  }
  for (const segment of simpleCommands(tokens)) {
    // A backslash inside a word is removed by the shell (`g\it` is `git`): the delivery guard reads the word the shell runs.
    const words = segment.map(word).map(item => guard === 'delivery' ? item.replace(/\\(.)/g, '$1') : item)
    // Also recognizes executable paths and common wrappers such as env or sudo.
    for (let i = 0; i < words.length; i++) {
      const executable = words[i].split('/').pop()
      // RTK wraps commands directly; `rtk proxy` passes the following command through raw.
      if (executable === 'rtk') {
        if (words[i + 1] === 'proxy') i++
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || ['env', 'sudo', 'command'].includes(executable ?? '')) continue
      const args = words.slice(i + 1)
      const flagC = args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg))
      if (/^(?:sh|bash|zsh)$/.test(executable ?? '') && flagC >= 0 && args[flagC + 1] !== undefined && bashMatchesGuard(args[flagC + 1], guard)) return true
      if (guard === 'delivery') {
        if (executable === 'git' || executable === 'gh') {
          // Skip global options, including those whose values are separate argv words.
          const takesValue = executable === 'git'
            ? ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path']
            : ['-R', '--repo', '--hostname']
          let n = 0
          while (n < args.length && args[n].startsWith('-')) {
            const option = args[n++]
            if (takesValue.includes(option)) n++
            if (option === '--') break
          }
          if (executable === 'git' && args[n] === 'push') return true
          if (executable === 'gh' && (args[n] === 'pr' && ['create', 'edit', 'merge', 'ready', 'comment'].includes(args[n + 1]) || args[n] === 'release' && args[n + 1] === 'create')) return true
        }
        break
      }
      if (executable === 'sed' && args.some(arg => /^-(?:[^-]*i|-[Ii]n-place)/.test(arg))) return true
      if (executable === 'perl' && args.some(arg => /^-[^-]*i/.test(arg))) return true
      if (/^(?:python3?|node)$/.test(executable ?? '') && segment.slice(i + 1).some(arg => /^<<-?$/.test(arg))) return true
      if (/^(?:cp|mv|touch|rm|rmdir|mkdir|install|ln|truncate)$/.test(executable ?? '') && args.some(arg => !arg.startsWith('-') && !/^[<>]/.test(arg) && !scratch(arg))) return true
      if (executable === 'tee' && args.some(arg => !arg.startsWith('-') && !/^[<>]/.test(arg) && !scratch(arg))) return true
      break
    }
  }
  return false
}

const dead = (ms: number | null) => {
  if (ms === null) return 'unknown'
  const minutes = Math.ceil(ms / 60000), hours = Math.floor(minutes / 60)
  return hours ? `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}` : `${minutes}m`
}
const localReset = (iso?: string | null, now?: string | number) => {
  if (!iso) return 'unknown'
  const date = new Date(iso)
  return date.toDateString() === new Date(now ?? Date.now()).toDateString()
    ? date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase()
    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}
// A window with no valid reset time says so in these words in the pane and in the Pacing line.
const RESET_UNAVAILABLE = 'Reset time unavailable'
const resetPhrase = (iso: string | null | undefined, now: string | number | undefined, prefix: string) =>
  iso && Number.isFinite(Date.parse(iso)) ? ` (${prefix}${localReset(iso, now)})` : ` (${RESET_UNAVAILABLE})`
const windowLabel = (name?: string) => /week/i.test(name ?? '') ? 'week' : /session|5h/i.test(name ?? '') ? '5h' : name
// A provider with no quota data is listed only when it is relevant (M17 increment 2). Both sources carry the same facts:
// the pacing snapshot (preferredProvider, nextWriter, the providers readPacing requires) and the plan rows (provider, why).
// Relevant, in any of these cases:
//   - the plan did not load (plan is undefined): relevance cannot be judged, so every provider with no data is listed;
//   - claude or codex (the pacing validation requires both);
//   - the preferred provider;
//   - the provider of the next writer (team-builder is claude, team-builder-codex is codex);
//   - a plan row names it as provider, whatever its decision;
//   - its name, taken from the closed set of provider keys of the snapshot, is a whole token in the reason (why) of a row
//     that is not ROUTED (the producer's waiting row has provider null and says "opencode-go confirmed exhausted").
// Every other provider with no data, with a loaded plan that does not point at it, is noise and is not listed.
// A token is whole when no letter, digit, underscore or hyphen touches it, so "opencode-go." counts and "xopencode-go" does not.
function relevantProviders(pacing: Pacing, plan?: { rows?: Array<{ provider?: string | null, decision?: string, why?: string }> }): Set<string> {
  const keys = Object.keys(pacing.providers)
  if (plan === undefined) return new Set(keys)
  const names = new Set(['claude', 'codex'])
  if (pacing.preferredProvider) names.add(pacing.preferredProvider)
  if (pacing.nextWriter) names.add(vendor(pacing.nextWriter))
  const reasons: string[] = []
  for (const row of Array.isArray(plan?.rows) ? plan.rows : []) {
    const provider = usable(row?.provider)
    if (provider) names.add(provider)
    if (row?.decision !== 'ROUTED' && typeof row?.why === 'string') reasons.push(row.why)
  }
  for (const key of keys) {
    const token = new RegExp(`(^|[^A-Za-z0-9_-])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`, 'i')
    if (reasons.some(why => token.test(why))) names.add(key)
  }
  return names
}
/** The pane's provider lines: quota remaining per window with the short local reset, or "data unavailable" for a relevant provider. */
export function quotaLines(pacing: Pacing, plan?: TeamPlan): string[] {
  const relevant = relevantProviders(pacing, plan)
  // Reset text is read against the snapshot's own time, as in the Pacing line; an invalid time falls back to the clock.
  const asOf = pacing.generatedAt && Number.isFinite(Date.parse(pacing.generatedAt)) ? pacing.generatedAt : undefined
  return Object.entries(pacing.providers).flatMap(([name, p]) => p.windows.length
    ? [`${name}: ${p.windows.map(w => `${windowLabel(w.name)} ${w.remainingPercent}% remaining${resetPhrase(w.resetsAt, asOf, 'resets ')}`).join(', ')}`]
    : relevant.has(name) ? [`${name}: data unavailable`] : [])
}
export function pacingContext(pacing: Pacing, plan?: TeamPlan): string {
  const sides = Object.entries(pacing.providers).filter(([, p]) => p.windows.length).map(([name, p]) =>
    `${name}: ${p.windows.map(w => `${windowLabel(w.name)} ${w.remainingPercent}% left${resetPhrase(w.resetsAt, pacing.generatedAt, 'resets ')}`).join(', ')} - ${p.expectedDeadTimeMs ? `would sit unused about ${dead(p.expectedDeadTimeMs)}` : 'no expected idle time'}`)
  const relevant = relevantProviders(pacing, plan)
  const unknown = Object.entries(pacing.providers).filter(([name, p]) => !p.windows.length && relevant.has(name)).map(([name]) => name)
  if (unknown.length) sides.push(`No quota data: ${unknown.join(', ')}`)
  return `Pacing: ${sides.join(' | ')}; ${pacing.nextWriter ? `next writer ${pacing.nextWriter}` : 'No writer selected'}.`
}
export function pacingBand(pacing: Pacing): string | undefined {
  const cap = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)
  const label = (w: { name?: string }) => /week/i.test(w.name ?? '') ? 'week' : (w.name ?? 'quota')
  const providers = Object.entries(pacing.providers).filter(([, p]) => p?.windows?.length)
  const destination = (name: string) => providers.find(([other, p]) => other !== name && !p.windows.some(w => w && (w.remainingPercent ?? 1) <= 0))?.[0]
  const sentences: string[] = []
  for (const [name, p] of providers) {
    const windows = p.windows.filter(Boolean)
    const to = destination(name)
    const handoff = (reset: string | null | undefined) => to ? `; delegated work ${reset ? 'moves' : 'goes'} to ${cap(to)}${reset ? ' until then' : ''}` : ''
    const empty = windows.find(w => typeof w.remainingPercent === 'number' && w.remainingPercent <= 0)
    if (empty) {
      sentences.push(`${cap(name)} ${label(empty)} is at 0% until ${localReset(empty.resetsAt, pacing.generatedAt)}${to ? `; delegated work goes to ${cap(to)}` : ''}`)
      continue
    }
    if (!constrained(p)) continue
    const flagged = windows.filter(w => w.tier === 'CONSERVE' || w.tier === 'CRITICAL')
    const pool = flagged.length ? flagged : windows
    const limiting = pool.slice().sort((a, b) => (b.expectedDeadTimeMs ?? 0) - (a.expectedDeadTimeMs ?? 0))[0]
    sentences.push(`${cap(name)} ${label(limiting)} runs out before ${localReset(limiting.resetsAt, pacing.generatedAt)} at this pace${handoff(limiting.resetsAt)}`)
  }
  return sentences.length ? sentences.join('. ') : undefined
}

/** Claude Code keeps running the hook it loaded at start; an update only takes effect after a restart. */
export function staleLoadWarning(loaded: string | undefined, installedText: string | undefined, pluginRoot?: string, cwd?: string): string | undefined {
  if (!loaded || !installedText) return undefined
  try {
    const plugins = JSON.parse(installedText)?.plugins ?? {}
    const marketplace = pluginRoot?.match(/\/plugins\/cache\/([^/]+)\/kairo-router\/[^/]+\/?$/)?.[1]
    const keys = Object.keys(plugins).filter(key => key.startsWith('kairo-router@'))
    const key = marketplace ? `kairo-router@${marketplace}` : !pluginRoot && keys.length === 1 ? keys[0] : undefined
    const entry = key ? plugins[key] : undefined
    const applicable = Array.isArray(entry) ? entry.filter(row => typeof row?.version === 'string') : []
    const scoped = applicable.filter(row => (row.scope === 'local' || row.scope === 'project') && row.projectPath === cwd && !!cwd)
    const rows = scoped.length ? scoped : applicable.filter(row => row.scope === 'user')
    const installed = rows.length === 1 ? rows[0].version : undefined
    return installed && installed !== loaded ? `kairo-router ${loaded} loaded, ${installed} installed: restart Claude Code` : undefined
  } catch { return undefined }
}

async function readOwnVersion($: EngineInterface): Promise<string | undefined> {
  try { return JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`) as string)?.version }
  catch { return undefined }
}

async function readStaleLoad($: EngineInterface, loaded: Promise<string | undefined>, cwd?: string): Promise<string | undefined> {
  try {
    const home = await $.env.get('HOME')
    if (!home) return undefined
    return staleLoadWarning(await loaded, await $.fs.read(`${home}/.claude/plugins/installed_plugins.json`) as string, String($.plugin.root ?? ''), cwd)
  } catch { return undefined }
}

/** Read text-bearing result fields, never arbitrary object string coercions. */
function resultText(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || depth > 8) return ''
  if (Array.isArray(value)) return value.map(item => resultText(item, depth + 1)).join('\n')
  const row = value as Record<string, unknown>
  return ['result', 'content', 'text', 'stdout', 'stderr', 'output', 'message', 'error']
    .map(key => resultText(row[key], depth + 1)).filter(Boolean).join('\n')
}

function exitInfo(value: unknown): { exitCode?: number, failed: boolean } {
  if (!value || typeof value !== 'object') return { failed: false }
  const row = value as Record<string, unknown>
  const nested = row.result && typeof row.result === 'object' ? row.result as Record<string, unknown> : {}
  const code = row.exitCode ?? nested.exitCode
  return {
    ...(typeof code === 'number' ? { exitCode: code } : {}),
    failed: (typeof code === 'number' && code !== 0) || row.isError === true || row.is_error === true || nested.isError === true || nested.is_error === true,
  }
}

/** An async acknowledgement is not a finished Agent result. */
function backgroundLaunch(value: unknown, requested?: boolean): { agentId?: string } | undefined {
  const result = (value as { result?: { status?: string, agentId?: string } } | undefined)?.result
  if (result?.status === 'async_launched') return { agentId: result.agentId }
  const text = resultText(value)
  if (requested && /working in the background|async agent launched/i.test(text)) {
    return { agentId: /agentId:\s*([^\s]+)/i.exec(text)?.[1] }
  }
  // The host may background a call on its own: then only its own acknowledgement counts,
  // never a finished report that happens to quote the phrase.
  const agentId = /^\s*Async agent launched\b[\s\S]*?\bagentId:\s*([^\s]+)/i.exec(text)?.[1]
  return agentId ? { agentId } : undefined
}

/**
 * The agent id a finished foreground Agent result reports for itself, when it does.
 * Subagent output precedes the host trailer and may quote other ids, so only the last
 * `agentId:` line counts, and only when nothing but the trailer's own parenthetical (and an
 * optional usage block) follows it. Anything less certain stays unverified.
 * The trailer shape comes from the existing test fixtures; it was not confirmed against a real host run.
 */
function reportedAgentId(value: unknown): string | undefined {
  const direct = (value as { agentId?: unknown, result?: { agentId?: unknown } } | undefined)
  const id = direct?.agentId ?? direct?.result?.agentId
  if (typeof id === 'string' && id) return id
  const text = resultText(value)
  let last: RegExpMatchArray | undefined
  for (const match of text.matchAll(/^[ \t]*agentId:[ \t]*([^\s)]+)/gim)) last = match
  if (!last) return undefined
  const rest = text.slice((last.index ?? 0) + last[0].length)
  return /^(?:[ \t]*\([^\n]*\))?[ \t]*(?:\n\s*<usage>[\s\S]*?<\/usage>)?\s*$/.test(rest) ? last[1] : undefined
}

/** Models named by the assistant messages of a subagent transcript, in order. Never api-request lines, never meta files. */
function transcriptModels(text: string): string[] {
  const models: string[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"model"')) continue
    try {
      const row = JSON.parse(line)
      const model = row?.type === 'assistant' || row?.message?.role === 'assistant' ? row?.message?.model : undefined
      if (typeof model === 'string' && model && !model.startsWith('<')) models.push(model)
    } catch { /* A partial or foreign line is not evidence. */ }
  }
  return models
}

/** Few distinct models run in one subagent; the cap keeps argv and the trace payload bounded however long the transcript is. */
const MAX_OBSERVED_MODELS = 8
/** Distinct model ids, most frequent first (ties keep first-seen order), at most MAX_OBSERVED_MODELS. */
function distinctByFrequency(models: string[]): string[] {
  const counts = new Map<string, number>()
  for (const model of models) counts.set(model, (counts.get(model) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_OBSERVED_MODELS).map(([model]) => model)
}

/** Bound even a process transport that fails to settle its own timeout. */
class BoundedTimeout extends Error {}

async function bounded<T>(run: () => Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BoundedTimeout('accounting or route timed out')), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

async function readPacing($: EngineInterface, cwd?: string): Promise<Pacing | undefined> {
  try {
    const ran = await bounded(() => runKairo($, ['team', 'pacing', '--json', '--no-wait', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000 }))
    if (ran.timedOut || ran.exitCode !== 0) return undefined
    const value = JSON.parse(ran.stdout)
    const valid = value?.ok === true && value.providers?.claude && value.providers?.codex
      && [null, 'claude', 'codex'].includes(value.preferredProvider)
      && [null, 'team-builder', 'team-builder-codex'].includes(value.nextWriter)
      && Object.values(value.providers).every((p: any) => p && [null, 'HEALTHY', 'WATCH', 'CONSERVE', 'CRITICAL'].includes(p.tier)
        && (p.expectedDeadTimeMs === null || typeof p.expectedDeadTimeMs === 'number' && Number.isFinite(p.expectedDeadTimeMs) && p.expectedDeadTimeMs >= 0)
        && Array.isArray(p.windows) && p.windows.every((w: any) => w && typeof w.name === 'string'
          && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100
          && (w.resetsAt === null || typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt)))))
    return valid ? value : undefined
  } catch { return undefined }
}

type PlanRow = { cell?: { id: string, name: string } | null, seatKind?: 'lead' | 'worker', role: string, provider: string | null, modelId: string | null, displayName: string | null, decision: string, waitUntil?: string | null, why?: string, independence?: string, launchDenial?: string, seat?: PlanSeat }
// The approved official seat the routes command carries beside a row (display only; the row's own model stays null while the route is blocked).
type PlanSeat = { available?: boolean, provider?: string | null, model?: string | null, effort?: string | null, state?: string, waitsForTask?: boolean }
type TeamPlan = { rows: PlanRow[], fingerprint: string, orchestrator?: { role: string, model: string, permission: string } }
// What the routes command said: a plan, "none" (it answered status none with no rows: no team or plan configured), or
// "unavailable" (it failed, timed out, printed malformed output, or answered something that fits neither case).
type PlanRead = { plan: TeamPlan, state: 'plan' } | { plan?: undefined, state: 'none' | 'unavailable' }
async function readPlan($: EngineInterface, cwd?: string): Promise<PlanRead> {
  const unavailable = { state: 'unavailable' } as const
  try {
    const ran = await bounded(() => runKairo($, ['team', 'routes', '--json', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000 }))
    if (ran.timedOut || ran.exitCode !== 0) return unavailable
    const plan = JSON.parse(ran.stdout)
    if (plan?.status === 'none' && Array.isArray(plan.rows) && plan.rows.length === 0) return { state: 'none' }
    if (plan?.status === 'none') return unavailable
    if (typeof plan?.fingerprint !== 'string' || !plan.fingerprint || !Array.isArray(plan.rows) || !plan.rows.length || !plan.rows.every((r: any) => r && typeof r.role === 'string' && (r.provider === null || typeof r.provider === 'string') && (r.modelId === null || typeof r.modelId === 'string') && (r.displayName === null || typeof r.displayName === 'string') && typeof r.decision === 'string')) return unavailable
    // A model recommendation is not evidence that Claude Code can launch its native target.
    await Promise.all(plan.rows.filter((row: PlanRow) => row.decision === 'ROUTED').map(async (row: PlanRow) => {
      try {
        const routed = await bounded(() => runKairo($, ['team', 'route', '--role', row.role, '--host', 'claude-code', ...(cwd ? ['--cwd', cwd] : []), '--json'], { timeoutMs: 2000 }))
        if (routed.timedOut || routed.exitCode !== 0) return
        const route = JSON.parse(routed.stdout)
        if (route.decision !== 'ROUTED' || route.provider !== row.provider) return
        // The agent the core's route names; else, for a Claude route, the role's canonical agent name the core's route carries (`roleAgentName`: the ONE
        // derivation, never derived here). A route without a usable one (null: the role has no role agent because its name would collide with a transport
        // wrapper; absent: a route from an older CLI) has no native role agent: the row is unlaunchable, the fail-closed path of an unregistered agent.
        // A non-Claude provider launches through its wrapper.
        const native = typeof route.targetAgent === 'string' && route.targetAgent.trim() ? route.targetAgent
          : row.provider === 'claude' ? (typeof route.roleAgentName === 'string' && route.roleAgentName.trim() ? route.roleAgentName.trim() : null)
          : `kairo-${row.provider}`
        row.launchDenial = native ? await agentDenial($, native, cwd)
          : `${row.role}: no native agent is registered for this role (the route names none). Run kairo team roles sync to register agents.`
        // L2 U4: a Claude role agent that is not installed launches through the contained transport the core's route names (`launchTransport`: it says so
        // only for an installed kairo-claude and a role that may launch through a transport, so a delivering role never gets one until T6). The launch
        // verdict of the transport is the core's too; a route-named agent, an absent roleAgentName or a denied transport keep today's denial.
        const viaTransport = typeof route.launchTransport === 'string' && route.launchTransport.trim() ? route.launchTransport.trim() : null
        if (row.launchDenial && viaTransport && native && row.provider === 'claude' && !(typeof route.targetAgent === 'string' && route.targetAgent.trim())) {
          // Only an explicit allow verdict clears the denial: a timeout, a failed or malformed answer or a missing verdict is no permission (fail closed).
          if (await agentAllowed($, viaTransport, cwd)) row.launchDenial = undefined
        }
        // L2 U4 (P2): the core's reason a delivering role is not launched through the installed transport, in front of the denial that stands (the table cuts a reason at 60 characters). Carried, never derived.
        if (row.launchDenial && native && row.provider === 'claude' && typeof route.launchTransportRefusal === 'string' && route.launchTransportRefusal.trim()) {
          row.launchDenial = `${route.launchTransportRefusal.trim()} ${row.launchDenial}`
        }
      } catch { /* Preserve the existing fail-open behavior when Kairo is unavailable. */ }
    }))
    if (plan.rows.some((row: PlanRow) => row.launchDenial)) plan.fingerprint += JSON.stringify(plan.rows.map((row: PlanRow) => row.launchDenial ?? null))
    return { plan, state: 'plan' }
  } catch { return unavailable }
}
// Table cells are separated by pipes and rows by newlines: no cell text may carry either, or any control character.
const cleanCell = (text: unknown): string => typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029|]+/g, ' ').replace(/\s+/g, ' ').trim() : ''
// Blank text and the placeholders a producer may print for a missing value count as absent.
const usable = (text: unknown): string => {
  const value = cleanCell(text)
  return /^(unknown|null|undefined)$/i.test(value) ? '' : value
}
// A reason is shown as one line: first line, cleaned, cut by code points (never splits an emoji). The model-bound context
// and the session notice keep 60; the pane, which costs the model nothing, passes PANE_REASON_CHARS. The producer's
// blocked-route text is "No role-compatible model is available for <role>. <band note>" (project-router.js): a 22 character
// role plus the 84 character note "All Builders must use codex; the other provider ..." is about 150, so the pane's 160
// keeps the cause (the note) that a 60 character cut dropped after the role name.
const MAX_REASON_CHARS = 60
const PANE_REASON_CHARS = 160
function oneLineReason(why: unknown, max = MAX_REASON_CHARS): string {
  const first = typeof why === 'string' ? why.split(/\r\n|\r|\n/).find(line => cleanCell(line)) ?? '' : ''
  const text = cleanCell(first)
  // A reason that is only a placeholder word, or carries the phrase "waiting until unknown", counts as absent.
  if (/^(unknown|null|undefined|none|n\/a)$/i.test(text) || /waiting until unknown/i.test(text)) return ''
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 3).join('')}...` : chars.join('')
}
// Decisions the core emits (src/global/team/routing-input-cache.js, project route decisions, execution-router.js).
// Any other value is free text and is never echoed.
const KNOWN_DECISIONS = new Set(['ROUTED', 'STALE', 'ERROR', 'NOT_ROUTED', 'ADMISSION_UNAVAILABLE', 'MANUAL_HANDOFF', 'NO_PROVIDER_AVAILABLE'])
const roleName = (row: PlanRow): string => {
  const role = cleanCell(row.role)
  return role.toLowerCase() === 'unknown' ? '' : role
}
// Pane rows for the plan state (OD-MVP-M17 final adjustment). The diagnostic command reads the team state and is for the pane only.
export const PLAN_NOT_CONFIGURED = 'Plan not configured'
export const NO_ELIGIBLE_ROUTES = 'No eligible routes'
// Shown once, under the table, instead of the same long reason on every role that waits for a linked task (same sentence as kairo team routes).
export const TASK_LINK_FOOTER = 'Roles run when a task is linked (Kairo-Task-Id).'
const PLAN_DIAGNOSTIC = 'kairo team onboarding --json'
export function planTable(plan: TeamPlan, reasonChars = MAX_REASON_CHARS): string {
  // One line per row, or null when the row has no usable role.
  const renderRow = (row: PlanRow): string | null => {
    const role = roleName(row)
    if (!role) return null
    const name = usable(row.displayName) || usable(row.modelId)
    const provider = usable(row.provider)
    // A blocked official route carries no model, but its approved seat does: show that seat, never "not assigned".
    const seat = seatOnly(row)
    const seatModel = usable(seat?.model)
    const seatTarget = !seat ? '' : seat.available === false ? 'no eligible model'
      : seatModel ? `${seatModel} (${[usable(seat.provider), usable(seat.effort)].filter(Boolean).join(', ')})` : ''
    const target = seatTarget || (name && provider ? `${name} (${provider})` : name || provider || 'not assigned')
    const decision = typeof row.decision === 'string' ? row.decision.trim() : ''
    const reason = () => oneLineReason(row.why, reasonChars) || 'No information'
    const state = row.launchDenial ? `unlaunchable: ${oneLineReason(row.launchDenial, reasonChars)}`
      : seatTarget && oneLineReason(seat?.state, reasonChars) ? oneLineReason(seat?.state, reasonChars)
      : decision === 'ROUTED' ? (row.independence === 'builder-provider' || row.why?.includes('Not provider-independent:') ? 'routed (not independent)' : 'routed')
      : /^WAIT(_[A-Z_]+)?$/.test(decision)
        ? (row.waitUntil && Number.isFinite(Date.parse(row.waitUntil))
          ? `waiting until ${new Date(row.waitUntil).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
          : `waiting: ${reason()}`)
        : KNOWN_DECISIONS.has(decision) ? decision.toLowerCase() : reason()
    return `${role} | ${target} | ${state}`
  }
  // The routes command emits one freshly evaluated row per approved role, in team order (team-plan.js routeRow,
  // team-routes-view.js), not history, so recency is never inferred. Only an exact duplicate (same cell, same
  // rendered line) is drawn once; rows for one role that differ are all kept, in producer order.
  const seen = new Set<string>()
  const drawn: Array<{ row: PlanRow, line: string }> = []
  for (const row of plan.rows) {
    const line = renderRow(row)
    if (line === null) continue
    const key = `${row.cell?.id ?? ''}\u0000${line}`
    if (seen.has(key)) continue
    seen.add(key)
    drawn.push({ row, line })
  }
  const lines = [`Master Orchestrator (${usable(plan.orchestrator?.model) || 'session model'})`, 'Team tree | Model (provider) | Now']
  const cells = new Map<string, { name: string, rows: Array<{ row: PlanRow, line: string }> }>()
  const other: Array<{ row: PlanRow, line: string }> = []
  for (const item of drawn) {
    const { row } = item
    if (!row.cell?.id || !row.cell.name) { other.push(item); continue }
    if (!cells.has(row.cell.id)) cells.set(row.cell.id, { name: cleanCell(row.cell.name), rows: [] })
    cells.get(row.cell.id)!.rows.push(item)
  }
  for (const cell of cells.values()) {
    lines.push(cell.name)
    for (const { line } of [...cell.rows.filter(i => i.row.seatKind === 'lead'), ...cell.rows.filter(i => i.row.seatKind !== 'lead')]) lines.push(`  ${line}`)
  }
  if (other.length) lines.push('Other', ...other.map(i => `  ${i.line}`))
  if (drawn.some(({ row }) => seatOnly(row)?.waitsForTask === true)) lines.push(TASK_LINK_FOOTER)
  return lines.join('\n')
}
// The seat a row shows in place of a model: only a row that has no model and no provider of its own.
function seatOnly(row: PlanRow): PlanSeat | undefined {
  return !usable(row.displayName) && !usable(row.modelId) && !usable(row.provider) && row.seat && typeof row.seat === 'object' ? row.seat : undefined
}
// The pane's closing note when nothing can run. When the only cause is the missing linked task (a role with no eligible model is not a cause of its own),
// the task footer under the table already says so and "No eligible routes" would repeat it.
export function noEligibleRoutes(plan: TeamPlan): string[] {
  if (plan.rows.some(row => row?.decision === 'ROUTED' && !row.launchDenial)) return []
  const waits = plan.rows.some(row => row && seatOnly(row)?.waitsForTask === true)
  const other = plan.rows.filter(row => row && seatOnly(row)?.waitsForTask !== true && seatOnly(row)?.available !== false)
  return waits && !other.length ? [] : [NO_ELIGIBLE_ROUTES]
}
// Static sentences of the per-prompt router context, exported so the context budget can measure them.
export const PLAN_TABLE_SENTENCE = 'Inline steps run as Orchestrator (session model); delegated steps must use these rows.'
export const PLAN_REMINDER = 'Before the first implementation step, show Step | Role | Model (provider) | Inline or delegated. Resolve delegated models with kairo team route --role ROLE; inline steps read Orchestrator (session model).'
// The pane shows a count and the command that lists the pending verdicts, never the agent names.
export function verdictsLine(count: number): string {
  return count ? `Verdicts: ${count} pending (list: kairo team verdict --pending)` : 'Verdicts: 0 pending'
}
export function pendingVerdictReminder(count: number): string {
  return `Kairo: ${count} delegated ${count === 1 ? 'result waits' : 'results wait'} for a verdict; after verifying, run kairo team verdict --agent NAME --result pass or fail.`
}
async function notice($: EngineInterface, text: string): Promise<boolean> {
  try {
    const result = await bounded(() => $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } }))
    return !result.deny
  } catch { return false }
}

/** The parent of an Agent call: the Claude session, its transcript and the tool_use id of the call (Slice 1 continuation, L11). */
type ParentCall = { sessionId?: string, transcriptPath?: string, toolUseId?: string, facts?: ParentFacts }

/**
 * What the hook itself had when it asked about the parent of an Agent call: where the transcript path came from (the event, the engine session
 * or nowhere) and which of the three parts it holds. Booleans and one enum only, never a value: these separate a wrong path or session passed
 * by the hook from a transcript that was not yet written when the core read it.
 */
type ParentFacts = { pathSource: 'event' | 'engine' | 'none', hasSessionId: boolean, hasTranscriptPath: boolean, hasToolUseId: boolean }

/** The keys of the core's parent-lookup `billing.diagnostic` the hook records in the routing-trace row of a billing denial (metadata only; the core validates them again). */
const PARENT_DIAGNOSTIC_KEYS = ['bytes', 'mtimeMs', 'tailTruncated', 'parsed', 'shaped', 'assistant', 'torn', 'lastLineTorn', 'lastRowAt', 'sessionIdInRows', 'toolUseIdRef', 'idMentionedElsewhere', 'checkedAt'] as const

const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined

/** The session id of an event: its own `session_id` field when it carries one, else the engine session. undefined when neither answers. */
async function sessionIdOf($: EngineInterface, e: unknown): Promise<string | undefined> {
  const own = nonEmpty((e as { session_id?: unknown } | undefined)?.session_id)
  if (own) return own
  try { return nonEmpty(await bounded(async () => $.session.id(), 1000)) } catch { return undefined }
}

/**
 * The parent of this Agent call, so the core can read the exact parent message when the launch inherits the parent model. The tool_use id
 * comes from the event; the session id and transcript path from the event when it carries them (the PreToolUse fields), else from the
 * engine session ($.session.id, $.session.info). A missing part is left out: the core then cannot identify the parent and blocks an
 * inherited launch. Bounded and never throwing.
 */
async function parentCall($: EngineInterface, e: unknown): Promise<ParentCall> {
  const event = (e ?? {}) as { tool_use_id?: unknown, session_id?: unknown, transcript_path?: unknown }
  const toolUseId = nonEmpty(event.tool_use_id)
  if (!toolUseId) return { facts: { pathSource: nonEmpty(event.transcript_path) ? 'event' : 'none', hasSessionId: Boolean(nonEmpty(event.session_id)), hasTranscriptPath: Boolean(nonEmpty(event.transcript_path)), hasToolUseId: false } }
  let sessionId = nonEmpty(event.session_id)
  let transcriptPath = nonEmpty(event.transcript_path)
  const fromEvent = Boolean(transcriptPath)
  // $ is always spelled $.noun.event(...) at the call site: the mod compiler refuses $.session bound to a local (S8). An engine without
  // these events throws inside the async callback, which the catch turns into a missing part, as before.
  if (!sessionId) { try { sessionId = nonEmpty(await bounded(async () => $.session.id(), 1000)) } catch { sessionId = undefined } }
  if (!transcriptPath) { try { transcriptPath = nonEmpty(((await bounded(async () => $.session.info(), 1000)) as { transcriptPath?: unknown } | undefined)?.transcriptPath) } catch { transcriptPath = undefined } }
  return { sessionId, transcriptPath, toolUseId, facts: { pathSource: fromEvent ? 'event' : transcriptPath ? 'engine' : 'none', hasSessionId: Boolean(sessionId), hasTranscriptPath: Boolean(transcriptPath), hasToolUseId: true } }
}

/** Why check-agent gave no usable verdict: an availability problem of Kairo, never a billing decision (owner decision L12). */
type Unavailable = { cause: 'timeout' | 'missing' | 'incompatible' | 'nonzero' | 'invalid' | 'error', detail?: string }

/**
 * The core's verdict on one Agent launch (kairo team check-agent): its name, and the billing of the model it would run. The core resolves
 * the effective model (the explicit model, else the agent definition's model, else CLAUDE_CODE_SUBAGENT_MODEL, else the parent model it
 * reads from the exact parent message) and applies the central billing policy; the hook only relays the answer. `billing` is the billing
 * refusal alone, so a caller that does not enforce agent names still honors it. `unavailable` says why no usable answer came back; the
 * caller denies the launch then (L12: no fail-open, no retry that drops a flag, no silent fallback).
 * The launch's execution id lets the core answer `authorityRequired` (Stage 02 Unit 6): the project's launch authority is active and this
 * native launch carries a grant, taken at the launch boundary (kairo team grant-agent) and settled when it stops (kairo team settle-agent).
 */
async function agentLaunchVerdict($: EngineInterface, agent: string | undefined, cwd: string | undefined, model: string | undefined, parent: ParentCall = {}, executionId?: string, taskId?: string): Promise<{ denial?: string, billing?: string, diagnostic?: Record<string, unknown>, unavailable?: Unavailable, authorityRequired?: boolean, seatBilled?: { provider: string, model: string } }> {
  const parentArgs = parent.sessionId && parent.transcriptPath && parent.toolUseId
    ? ['--session-id', parent.sessionId, '--transcript-path', parent.transcriptPath, '--tool-use-id', parent.toolUseId] : []
  let ran: { exitCode?: number | null, stdout: string, stderr?: string, timedOut?: boolean }
  try {
    ran = await bounded(() => runKairo($, ['team', 'check-agent', '--agent', agent ?? '', ...(cwd ? ['--cwd', cwd] : []), ...(model ? ['--model', model] : []), ...parentArgs,
      ...(executionId ? ['--execution-id', executionId] : []), ...(taskId ? ['--task-id', taskId] : []), '--json'], { timeoutMs: 2000 }))
  } catch (error) {
    const text = String((error as { message?: unknown })?.message ?? error)
    if ((error as { code?: unknown })?.code === 'ENOENT' || /ENOENT|not found/i.test(text)) return { unavailable: { cause: 'missing', detail: oneLineReason(text) } }
    return { unavailable: /timed out/i.test(text) ? { cause: 'timeout' } : { cause: 'error', detail: oneLineReason(text) } }
  }
  if (ran.timedOut) return { unavailable: { cause: 'timeout' } }
  if (ran.exitCode === 127) return { unavailable: { cause: 'missing', detail: oneLineReason(ran.stderr) } }
  if (ran.exitCode !== 0) {
    // check-agent itself always exits 0; a non-zero exit is the CLI refusing the call, typically an older core without the parent flags.
    const option = /Unknown option "([^"]+)"/.exec(String(ran.stderr ?? ''))?.[1]
    return { unavailable: option ? { cause: 'incompatible', detail: option } : { cause: 'nonzero', detail: `exited with code ${ran.exitCode}${ran.stderr ? `: ${oneLineReason(ran.stderr)}` : ''}` } }
  }
  let verdict: any
  try { verdict = JSON.parse(ran.stdout) } catch { return { unavailable: { cause: 'invalid' } } }
  if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict) || typeof verdict.allowed !== 'boolean') return { unavailable: { cause: 'invalid' } }
  const billing = verdict.code === 'billing_blocked' && typeof verdict.reason === 'string' && verdict.reason ? verdict.reason
    : verdict.billing?.code === 'billing_blocked' && typeof verdict.billing.message === 'string' && verdict.billing.message ? verdict.billing.message : undefined
  // The core's metadata-only parent-lookup facts of a billing refusal, copied by allowlist; recorded in the trace row, never shown or acted on.
  const found = verdict.billing?.diagnostic
  const diagnostic = billing && found && typeof found === 'object' && !Array.isArray(found)
    ? Object.fromEntries(PARENT_DIAGNOSTIC_KEYS.filter(key => key in found).map(key => [key, found[key]])) : undefined
  const authorityRequired = verdict.allowed === true && verdict.authority?.state === 'required' && typeof executionId === 'string' && verdict.authority.executionId === executionId
  return { denial: verdict.allowed === false && typeof verdict.reason === 'string' && verdict.reason ? verdict.reason : undefined, billing, ...(diagnostic && Object.keys(diagnostic).length ? { diagnostic } : {}), ...(authorityRequired ? { authorityRequired } : {}),
    ...(verdict.allowed === true && typeof verdict.seatBilled?.provider === 'string' && verdict.seatBilled.provider && typeof verdict.seatBilled?.model === 'string' && verdict.seatBilled.model ? { seatBilled: { provider: verdict.seatBilled.provider, model: verdict.seatBilled.model } } : {}) }
}

/** The deny text of an availability block: its cause and the fix, worded apart from a billing block ("Kairo billing denied ..."). */
export function availabilityDenial(unavailable: Unavailable): string {
  const head = 'Kairo is unavailable, so this Agent launch was blocked (not a billing decision): kairo team check-agent'
  const why = {
    timeout: ['did not answer within 2 seconds', 'check that `kairo team check-agent --agent NAME --json` answers quickly (run `kairo doctor`), then retry'],
    missing: [`could not be started${unavailable.detail ? ` (${unavailable.detail})` : ''}`, 'make sure the kairo CLI is installed and on PATH for Claude Code (`kairo --version`), then retry'],
    incompatible: [`does not support the option ${unavailable.detail ?? 'it was given'}: the installed Kairo core is older than this kairo-router plugin`, 'update the Kairo core to the version that ships this plugin (`kairo upgrade`), then retry'],
    nonzero: [unavailable.detail ?? 'failed', 'run the same command by hand or `kairo doctor` to see the error, then retry'],
    invalid: ['answered with no valid verdict (no JSON object with a boolean `allowed`)', 'update the Kairo core so the core and the plugin match (`kairo upgrade`), or run `kairo doctor`'],
    error: [`could not run${unavailable.detail ? ` (${unavailable.detail})` : ''}`, 'run `kairo doctor`, then retry'],
  }[unavailable.cause]
  return `${head} ${why[0]}. Nothing was launched and no other model was used. Fix: ${why[1]}.`
}

async function agentDenial($: EngineInterface, agent: string | undefined, cwd?: string): Promise<string | undefined> {
  try {
    const ran = await bounded(() => runKairo($, ['team', 'check-agent', '--agent', agent ?? '', ...(cwd ? ['--cwd', cwd] : []), '--json'], { timeoutMs: 2000 }))
    if (ran.timedOut || ran.exitCode !== 0) return undefined
    const verdict = JSON.parse(ran.stdout)
    return verdict?.allowed === false && typeof verdict.reason === 'string' && verdict.reason ? verdict.reason : undefined
  } catch { return undefined }
}

/**
 * check-agent's verdict on an agent name: allowed only when it answered (exit 0, in time) with a JSON verdict whose `allowed` is explicitly true.
 * Any other outcome is not an allow; a reason is carried only when the core gave one.
 */
async function agentVerdict($: EngineInterface, agent: string, cwd?: string): Promise<{ allowed: boolean, reason?: string, code?: string }> {
  try {
    const ran = await bounded(() => runKairo($, ['team', 'check-agent', '--agent', agent, ...(cwd ? ['--cwd', cwd] : []), '--json'], { timeoutMs: 2000 }))
    if (ran.timedOut || ran.exitCode !== 0) return { allowed: false }
    const verdict = JSON.parse(ran.stdout)
    if (verdict?.allowed === true) return { allowed: true }
    return { allowed: false, ...(typeof verdict?.reason === 'string' && verdict.reason ? { reason: verdict.reason } : {}), ...(typeof verdict?.code === 'string' && verdict.code ? { code: verdict.code } : {}) }
  } catch { return { allowed: false } }
}
/** True only when check-agent explicitly allowed the agent. */
const agentAllowed = async ($: EngineInterface, agent: string, cwd?: string): Promise<boolean> => (await agentVerdict($, agent, cwd)).allowed

/** The transport that launches a routed Claude model the Agent tool cannot name. The core's route says whether it may (`launchTransport`). */
const CLAUDE_TRANSPORT = 'kairo-claude'
/**
 * L2 T6b (L17): a launch the routed model cannot be sent to exactly. The file model of an agent, the host model and a toast are never the answer;
 * the launch is denied with this reason (`provider` and `model` name the selected route for the trace row).
 */
class UnrepresentableModel extends Error {
  // No parameter properties: the plugin is also loaded by Node's strip-only TypeScript mode, which does not support them.
  provider: string
  model: string
  constructor(provider: string, model: string, why: string) {
    super(`Kairo cannot launch the routed Claude model ${model}: the Agent tool has no alias for it and ${why}. Nothing was launched, and neither the agent's own model nor the session model was used.`)
    this.provider = provider
    this.model = model
  }
}

/** One spelling for a path: forward slashes, resolved against `cwd`, with `.`, `..` and repeated separators collapsed. */
function collapsePath(path: string, cwd?: string): string {
  const slashed = path.trim().replace(/\\/g, '/')
  const absolute = slashed.startsWith('/') || /^[a-z]:\//i.test(slashed)
  const joined = !absolute && cwd ? `${cwd.replace(/\\/g, '/')}/${slashed}` : slashed
  const out: string[] = []
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!absolute) out.push('..'); continue }
    out.push(part)
  }
  return (joined.startsWith('/') ? '/' : '') + out.join('/')
}
const REGISTRY_FILE = 'docs/decisions/registry.json'
/** True for any spelling of the decision registry file (case-insensitive: macOS and Windows volumes fold case). */
function isRegistryPath(path: string | undefined, cwd?: string): boolean {
  if (!path) return false
  const normalized = collapsePath(path, cwd).toLowerCase()
  return normalized === REGISTRY_FILE || normalized.endsWith(`/${REGISTRY_FILE}`)
}

// macOS spells the same directory with and without its /private prefix; only these three aliases are folded.
const aliasRoot = (path: string) => path.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')
/** True when the absolute, collapsed `target` is `top` or inside it. */
function within(target: string, top: string): boolean {
  const a = aliasRoot(target), b = aliasRoot(top)
  return a === b || a.startsWith(b === '/' ? '/' : `${b}/`)
}
/** True when `path` (resolved against `base`) is `root` or inside it, by lexical comparison. The physical check follows. */
function insideRoot(path: string, root: string, base?: string): boolean {
  if (!root.startsWith('/')) return false
  return within(collapsePath(path, base), collapsePath(root))
}
/**
 * The two reads the write policy check needs, passed in so the check holds no engine handle: `kairo` runs a Kairo command (the hook binds
 * it to runKairo, so a managed router uses its bound runtime), `run` runs a plain process (the hook binds it to $.process.run).
 */
export type PolicyPorts = {
  kairo: (args: string[], init: { timeoutMs: number }) => Promise<any>
  run: (argv: string[], init: { timeoutMs: number }) => Promise<any>
}
/**
 * The physical spelling of an absolute path: `realpath` of its nearest existing ancestor, with the missing tail appended and collapsed
 * (a component that does not exist is not a link, so its `..` collapses lexically). The path is handed over as spelled, `..` included,
 * so a symbolic link followed by `..` resolves as the kernel resolves it. undefined (deny) when no ancestor resolves, a read fails for any
 * reason other than a missing component, a read times out, or the answer is not absolute.
 */
async function physicalPath(run: PolicyPorts['run'], path: string): Promise<string | undefined> {
  let head = path.replace(/\/+$/, '') || '/'
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth++) {
    const ran = await bounded(() => run(['realpath', '--', head], { timeoutMs: 2000 }))
    if (ran.timedOut) return undefined
    if (ran.exitCode === 0) {
      const real = String(ran.stdout ?? '').replace(/\r?\n$/, '')
      if (!real.startsWith('/')) return undefined
      return collapsePath([real, ...tail].join('/'))
    }
    // Climb only past a component realpath reports as missing: a missing component is not a link. Any other failure (permission,
    // symbolic link loop, I/O, not a directory, an unrecognized or localized message) refuses.
    if (!/: No such file or directory\s*$/.test(String(ran.stderr ?? ''))) return undefined
    if (head === '/') return undefined
    const cut = head.lastIndexOf('/')
    tail.unshift(head.slice(cut + 1))
    head = cut <= 0 ? '/' : head.slice(0, cut)
  }
  return undefined
}
/** `path` made absolute against `base`, with forward slashes, and NOT collapsed (see physicalPath). */
const spelledPath = (path: string, base: string) => {
  const slashed = path.trim().replace(/\\/g, '/')
  return slashed.startsWith('/') ? slashed : `${base.replace(/\\/g, '/')}/${slashed}`
}
/**
 * Whether the main session may write at THIS call, through one of the four structured edit tools. One bounded
 * `kairo team routes --json --cwd <session cwd>` read per write, through the `kairo` port (runKairo, like every other Kairo read), answered by the core's
 * policy (orchestratorWrites). Nothing is cached and no earlier answer is ever reused. The write passes only when ALL hold: the process
 * did not time out and exited with 0; its stdout is a JSON object that is not an error answer (a success answer has no `ok` field; the
 * error path prints `ok: false` and exits 1, and carries orchestratorWrites only as a diagnostic that never authorizes);
 * orchestratorWrites says direct with a non-empty reason, a non-empty projectKey (the canonical project identity, shared by linked
 * worktrees) and an absolute projectRoot (the physical checkout where writes are authorized); the session cwd and the edit target are
 * inside projectRoot, both lexically and physically (symbolic links resolved through the nearest existing ancestor). Paths are compared
 * against projectRoot, never against the key. Anything else denies. Exported for tests of the enabled path only: the hook reaches it
 * solely through directWritesAllowed, which refuses first while DIRECT_WRITES_ENABLED is false.
 */
export async function directPolicyPermits(ports: PolicyPorts, cwd: string | undefined, target: { path: string | undefined }): Promise<boolean> {
  if (!cwd) return false
  try {
    const ran = await bounded(() => ports.kairo(['team', 'routes', '--json', '--cwd', cwd], { timeoutMs: 2000 }))
    if (ran.timedOut || ran.exitCode !== 0) return false
    const answer = JSON.parse(ran.stdout)
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer) || 'ok' in answer) return false
    const policy = answer.orchestratorWrites
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy) || policy.mode !== 'direct') return false
    if (typeof policy.reason !== 'string' || !policy.reason.trim()) return false
    if (typeof policy.projectKey !== 'string' || !policy.projectKey) return false
    if (typeof policy.projectRoot !== 'string' || !policy.projectRoot.startsWith('/')) return false
    if (typeof target.path !== 'string' || !target.path.trim()) return false
    if (!insideRoot(cwd, policy.projectRoot) || !insideRoot(target.path, policy.projectRoot, cwd)) return false
    const root = await physicalPath(ports.run, policy.projectRoot)
    if (!root) return false
    const here = await physicalPath(ports.run, spelledPath(cwd, '/'))
    if (!here || !within(here, root)) return false
    const there = await physicalPath(ports.run, spelledPath(target.path, cwd))
    return Boolean(there) && within(there as string, root)
  } catch { return false }
}
/**
 * B1, enforced in the hook itself: direct mode is disabled until its guarantees are proven. While this is false no main-session write
 * passes, whatever the core answers (an older core may still answer direct), and no policy or path process is started. Only the Owner
 * flips it, in code; no profile, option, environment or core answer can.
 */
const DIRECT_WRITES_ENABLED: boolean = false
/**
 * Session id -> the cwd recorded at that session's own MAIN session start: the one scope the write guard authorizes against for writes of
 * that session. Keyed per session, so a later main session start never replaces an earlier session's scope. Bounded to 64 sessions; an
 * absent id or cwd records nothing and an unknown id has no scope.
 */
export class SessionScopes {
  private readonly scopes = new Map<string, string>()
  record(id: string | undefined, cwd: unknown): void {
    if (!id || typeof cwd !== 'string' || !cwd) return
    this.scopes.delete(id)
    this.scopes.set(id, cwd)
    if (this.scopes.size > 64) this.scopes.delete(this.scopes.keys().next().value as string)
  }
  get(id: string | undefined): string | undefined { return id ? this.scopes.get(id) : undefined }
}
/**
 * What `ls -ld` says about the last component of a path, never following a link: its kind and link count, or `missing`. undefined when
 * the answer cannot be read (timeout, any other failure, an unrecognized line), which every caller treats as a refusal.
 */
async function lsNode(run: PolicyPorts['run'], path: string): Promise<{ kind: 'missing' } | { kind: 'file' | 'dir' | 'link', links: number } | undefined> {
  const ran = await bounded(() => run(['ls', '-ld', '--', path], { timeoutMs: 2000 }))
  if (ran.timedOut) return undefined
  if (ran.exitCode !== 0) return /No such file or directory/.test(String(ran.stderr ?? '')) ? { kind: 'missing' } : undefined
  const line = /^([-dl])[rwxsStT-]{9}[@+.]?\s+(\d+)\s/.exec(String(ran.stdout ?? ''))
  return line ? { kind: line[1] === '-' ? 'file' : line[1] === 'd' ? 'dir' : 'link', links: Number(line[2]) } : undefined
}
/**
 * Claude Code's own auto-memory is host-owned state outside the repository: its system prompt tells the session to keep memories in
 * `<claude config dir>/projects/<project>/memory/` with the structured edit tools. The main session may edit exactly that directory of ITS
 * OWN project (the cwd recorded at its main session start): the project directory name is the cwd with every non-alphanumeric character
 * replaced by "-" (verified against ~/.claude/projects: `/Users/x/.config/rex` is `-Users-x--config-rex`), and the config directory is
 * CLAUDE_CONFIG_DIR, else HOME/.claude. Only a FLAT file passes (memory/<name>, no subdirectory: the auto-memory is flat) and the path is
 * never normalized: a backslash, NUL or control character denies, because the write tool receives the path as spelled and on POSIX a
 * backslash is an ordinary name character (`memory\escape` is a sibling of memory/, not inside it). The spelled path (`..` collapsed)
 * must be that direct child, then its physical location is resolved through symbolic links for the target, the memory directory and
 * the projects directory, and `ls -ld` (never following a link) must show projects/<project> and memory as real directories (or missing)
 * and the target as missing or a regular file with link count 1: a link, a hard-linked file or a special file denies.
 * RESIDUAL RACE: the check and the write are separate steps (this hook, then the host's write), and a PreToolUse hook cannot close the
 * gap; an actor that can write inside the memory directory could replace the checked target with a symbolic link in between. The flat,
 * link-count-1 rule only narrows what an attacker can prepare in advance; it does not make the check atomic.
 * The spelling check runs first and starts no process, so an ordinary repository write costs nothing here. Bash and shell file writes
 * are NOT covered: only the structured Edit, Write and MultiEdit reach this. Same rule as the core's claudeMemoryPathPermits
 * (src/global/team/orchestrator-writes.js); both are pinned by the shared memory-write-fixtures.
 */
export async function claudeMemoryWritePermits(ports: { home: () => Promise<string | undefined>, configDir: () => Promise<string | undefined>, run: PolicyPorts['run'] }, cwd: string | undefined, file: string | undefined): Promise<boolean> {
  try {
    if (!cwd || !cwd.startsWith('/') || typeof file !== 'string' || !file.trim()) return false
    // The path reaches the write tool as spelled: collapsePath turns backslashes into slashes, so none may pass.
    if (/[\\\u0000-\u001f\u007f]/.test(file)) return false
    const target = collapsePath(file, cwd)
    if (!/\/projects\/[^/]+\/memory\/[^/]+$/.test(target)) return false
    const home = ((await ports.home()) ?? '').trim()
    const config = ((await ports.configDir()) ?? '').trim() || (home ? `${home}/.claude` : '')
    if (!config.startsWith('/')) return false
    const projects = `${collapsePath(config)}/projects`
    const dirName = (path: string) => path.replace(/[^A-Za-z0-9]/g, '-')
    // Claude Code names the project after the cwd it resolved: the spelled cwd, then its physical spelling.
    const names = [dirName(collapsePath(cwd))]
    if (!target.startsWith(`${projects}/${names[0]}/memory/`)) {
      const here = await physicalPath(ports.run, spelledPath(cwd, '/'))
      if (here) names.push(dirName(here))
    }
    for (const name of names) {
      const memory = `${projects}/${name}/memory`
      if (!target.startsWith(`${memory}/`) || target.slice(memory.length + 1).includes('/')) continue
      const projectsReal = await physicalPath(ports.run, projects)
      const memoryReal = await physicalPath(ports.run, memory)
      if (!projectsReal || memoryReal !== `${projectsReal}/${name}/memory`) continue
      const spelled = spelledPath(file, cwd)
      const real = await physicalPath(ports.run, spelled)
      if (!real || !real.startsWith(`${memoryReal}/`) || real.slice(memoryReal.length + 1).includes('/')) continue
      // `ls -ld` never follows a link, so a dangling link (which realpath reports as missing) shows as a link and denies.
      const [project, dir, node] = [await lsNode(ports.run, `${projects}/${name}`), await lsNode(ports.run, memory), await lsNode(ports.run, spelled)]
      if (!project || !dir || !node) continue
      if (!['dir', 'missing'].includes(project.kind) || !['dir', 'missing'].includes(dir.kind)) continue
      if (node.kind === 'missing' || (node.kind === 'file' && node.links === 1)) return true
    }
    return false
  } catch { return false }
}
/** The one gate the main-session write guard calls. */
async function directWritesAllowed($: EngineInterface, cwd: string | undefined, target: { path: string | undefined }): Promise<boolean> {
  if (!DIRECT_WRITES_ENABLED) return false
  return directPolicyPermits({ kairo: (args, init) => runKairo($, args, init), run: (argv, init) => $.process.run(argv, init) }, cwd, target)
}

/** Supplemental launch acknowledgement; the core owns matching, provenance and remedy text. */
async function decisionDenial($: EngineInterface, prompt: string | undefined, cwd?: string): Promise<string | undefined> {
  const lines = (prompt ?? '').split(/\r?\n/)
  const heading = lines.findIndex(line => /^\s*#{1,6}\s+Allowed edit surfaces\s*$/i.test(line))
  if (heading < 0) return undefined
  const surfaces: string[] = []
  for (const line of lines.slice(heading + 1)) {
    if (/^\s*#{1,6}\s+/.test(line)) break
    const surface = line.trim().replace(/^[-*]\s+/, '').replace(/^`(.*)`$/, '$1').trim()
    if (surface) surfaces.push(surface)
  }
  if (!surfaces.length) return undefined
  const protectedDecision = surfaces.some(surface => { const path = collapsePath(surface).toLowerCase(); return path.startsWith('docs/decisions/') || path.includes('/docs/decisions/') })
  const unverifiable = 'Cannot verify decision sources for docs/decisions/; restore verification before launching this writer.'
  try {
    const ran = await bounded(() => runKairo($, ['decisions', 'check', `--text=${prompt ?? ''}`,
      ...surfaces.flatMap(surface => ['--surface', surface]), ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000 }))
    if (!ran.timedOut && ran.exitCode === 2) return `Decision Guard: ${ran.stdout.trim()}\nAdd the remedy line from Kairo to the delegated prompt.`
    if (ran.timedOut || ran.exitCode !== 0) return protectedDecision ? unverifiable : undefined
  } catch { return protectedDecision ? unverifiable : undefined }
  return undefined
}

/** Dispatch instructions for an approved plan; the plan itself goes to Kairo on stdin. */
async function dispatchContext($: EngineInterface, plan: string, cwd?: string): Promise<string | undefined> {
  try {
    const ran = await bounded(() => runKairo($, ['team', 'dispatch', ...(cwd ? ['--cwd', cwd] : []), '--json'], { timeoutMs: 3000, stdin: plan }), 3500)
    if (ran.timedOut || ran.exitCode !== 0) return undefined
    const value = JSON.parse(ran.stdout)
    return typeof value?.context === 'string' && value.context ? value.context : undefined
  } catch { return undefined }
}

/** Short, relevant CodeGraph context for a prompt; Kairo filters stale and vendored symbols. */
/**
 * Automatic checkpoint at a stable point. Fire-and-forget: the child runs under a spawn loop that is not
 * awaited (a spawn's loop outlives the hook that started it), so the host action never waits for it, and every
 * failure is swallowed. The checkpoint only writes a file; it never changes the host action.
 */
function checkpoint($: EngineInterface, gate: { busy: boolean }, trigger: 'commit' | 'delegate' | 'compact', cwd?: string, extra: string[] = [], onResult?: (stdout: string) => Promise<void>): void {
  // Single flight: while one checkpoint child runs, further triggers add nothing (the CLI throttles anyway).
  if (gate.busy) return
  gate.busy = true
  // Release only once: a later trigger may own the gate while this one runs its follow-up.
  let released = false
  const release = () => { if (!released) { released = true; gate.busy = false } }
  try {
    void (async () => {
      let stdout = ''
      try {
        for await (const piece of spawnKairo($, ['checkpoint', '--trigger', trigger, ...extra, ...(cwd ? ['--cwd', cwd] : [])])) {
          if (onResult && piece.stream === 'stdout') stdout += piece.text
        }
      } catch { /* Checkpoints must never block or fail the host action. */ }
      finally { release() }
      // The follow-up runs after the gate is free, so it cannot drop other triggers or clear their gate.
      try { if (onResult) await onResult(stdout) } catch { /* silent */ }
    })()
  } catch { release() }
}

/**
 * Assisted close (S3): after a commit checkpoint, ask Kairo whether this is a stable point worth a fresh session
 * and show one toast when it is. It only suggests: nothing closes, clears or compacts. Runs inside the unawaited
 * checkpoint loop, so the tool result never waits for it; every step is bounded and every failure is silent.
 * `shown` keeps one toast per HEAD (the CLI also records the HEAD it suggested for).
 */
async function suggestFreshSession($: EngineInterface, shown: Set<string>, inflight: Set<string>, stdout: string, cwd?: string): Promise<void> {
  let head: string | undefined
  try {
    const line = stdout.trim().split('\n').filter(Boolean).at(-1)
    const result = line ? JSON.parse(line) : undefined
    if (!result || result.written !== true || result.clean !== true || result.taskType !== 'feature' || typeof result.head !== 'string' || shown.has(result.head) || inflight.has(result.head)) return
    inflight.add(result.head)
    head = result.head
    const usage = await bounded(() => $.session.usage())
    const percent = usage?.context?.percent
    if (typeof percent !== 'number' || !Number.isFinite(percent)) return
    const ran = await bounded(() => runKairo($, ['checkpoint', '--decide', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000, stdin: JSON.stringify({ ...result, contextPercent: percent }) }))
    if (ran.timedOut || ran.exitCode !== 0) return
    const decision = JSON.parse(ran.stdout)
    if (decision?.suggest !== true || typeof decision.message !== 'string' || !decision.message) return
    // Marked shown before the toast: if the toast itself throws, that HEAD loses its suggestion (accepted, never repeated).
    shown.add(result.head)
    $.ui.toast(decision.message, { timeoutMs: 15000 })
  } catch { /* A suggestion is optional; it must never disturb the host. */ }
  finally { if (head) inflight.delete(head) }
}

async function codegraphContext($: EngineInterface, prompt: string, cwd?: string): Promise<string | undefined> {
  try {
    const ran = await bounded(() => runKairo($, ['team', 'prompt-context', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000, stdin: JSON.stringify({ prompt, cwd }) }), 2500)
    const text = ran.stdout.trim()
    return !ran.timedOut && ran.exitCode === 0 && text.startsWith('CodeGraph') ? text : undefined
  } catch { return undefined }
}

/** Display assigned work, not transport identity or proof of provider execution. */
function launchParts(route: Route, launched: { subagent_type?: string, prompt?: string }, ownModels: ReadonlyMap<string, string> = new Map()) {
  const prompt = launched.prompt ?? ''
  const explicitRole = /^Role:[ \t]*([^\r\n(.]+)/im.exec(prompt)?.[1]?.trim()
  const routedRole = route.role?.trim()
  const role = routedRole && routedRole !== launched.subagent_type && !/^(?:kairo-|team-)/.test(routedRole) ? routedRole : explicitRole
  const fixedModel = vendor(launched.subagent_type ?? '') === 'claude' ? undefined : ownModels.get(launched.subagent_type ?? '')
  // Only provider bridges interpret kairo-model; a fixed agent ignores that line.
  const bridgeProvider = /^kairo-(codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/.exec(launched.subagent_type ?? '')?.[1]
  const bridgeModel = bridgeProvider
    ? /^kairo-model:[ \t]+(\S+)[ \t]*\r?$/m.exec(prompt)?.[1] : undefined
  const model = fixedModel ?? (bridgeProvider ? bridgeModel : route.targetModel === 'agent-own' ? undefined : route.targetModel)
  // A fixed agent runs its own vendor's model, so the provider must name that vendor, not the routed role's.
  const provider = bridgeProvider ?? (fixedModel ? vendor(launched.subagent_type ?? '') : route.provider)
  return { role: role || 'Unknown role', model: model && model !== 'agent-own' ? model : 'Model unconfirmed', provider }
}
function launchLabel(route: Route, launched: { subagent_type?: string, prompt?: string }, ownModels?: ReadonlyMap<string, string>): string {
  const p = launchParts(route, launched, ownModels)
  return `${p.role} — ${p.model} · ${p.provider}`
}

/** Engine modes the spinner knows; with nothing real to name it shows no word, only time and tokens. */
const spinnerModes = new Set(['thinking', 'requesting', 'responding', 'tool-input', 'tool-use'])

const newRandomId = () => globalThis.crypto?.randomUUID?.() ?? `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/**
 * Claude Code is one routing host; provider selection belongs to Kairo.
 *
 * Core-hook protocol (options.launchProtocol === true, off by default until the coordinated activation): the launch asks the
 * core with --launch-protocol and applies the returned directive through applyDirective(), the only place that changes a launch
 * from a decision. Every legacy decision site below (explicitModelVerdict, admissionRefusal, the excluded/exhausted rejection,
 * nextCandidate, the pacing downgrade, the model alias fallback and the gentle-owned bypass) stays byte-identical and runs ONLY
 * on the legacy path: protocol off, a contract_inactive envelope, a disabled contract (X1) or an older core. With a valid
 * directive none of them runs.
 */
/**
 * Runtime Convergence S6/S7: a router installed from a managed distribution carries `kairo-managed.json` next to its
 * plugin.json and runs the BOUND runtime recorded in `<HARNESS_HOME or HOME>/.harness/managed/runtime.json`, never a `kairo`
 * found on PATH. When that state is absent, corrupt or incompatible the router reports the state and runs nothing; it never
 * falls back silently. A router without the identity file (the legacy marketplace install) keeps calling `kairo` as before.
 */
export const MANAGED_COMPATIBILITY = 'kairo.managed-runtime/v1'
export const MANAGED_STATE_SCHEMA = 'kairo.managed-state/v1'
export type ManagedBinding = { mode: 'legacy' }
  | { mode: 'managed', state: 'valid', command: [string, string] }
  | { mode: 'managed', state: 'absent' | 'corrupt' | 'incompatible', reason: string }
const absolute = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/')
export function managedBinding(identityText: string | undefined, stateText: string | undefined): ManagedBinding {
  if (identityText === undefined) return { mode: 'legacy' }
  const fail = (state: 'absent' | 'corrupt' | 'incompatible', reason: string): ManagedBinding => ({ mode: 'managed', state, reason })
  let identity: any
  try { identity = JSON.parse(identityText) } catch { return fail('corrupt', 'the plugin identity is unreadable') }
  if (typeof identity?.compatibility !== 'string' || !identity.compatibility) return fail('corrupt', 'the plugin identity has no compatibility')
  if (stateText === undefined) return fail('absent', 'no managed runtime state is installed')
  let state: any
  try { state = JSON.parse(stateText) } catch { return fail('corrupt', 'the managed state is not valid JSON') }
  if (typeof state?.compatibility === 'string' && state.compatibility !== identity.compatibility) {
    return fail('incompatible', `the managed state is ${state.compatibility}, this router needs ${identity.compatibility}`)
  }
  if (state?.schema !== MANAGED_STATE_SCHEMA || !absolute(state.nodePath) || !absolute(state.runtimeRoot)
    || state.cliPath !== `${state.runtimeRoot}/bin/kairo.js`) return fail('corrupt', 'the managed state is malformed')
  return { mode: 'managed', state: 'valid', command: [state.nodePath, state.cliPath] }
}
export function managedBindingReport(binding: ManagedBinding): string | undefined {
  return binding.mode === 'managed' && binding.state !== 'valid'
    ? `Kairo managed runtime ${binding.state}: ${binding.reason}. The router does not fall back to a kairo on PATH; reinstall or roll back the managed runtime.`
    : undefined
}
const managedReported = new Set<string>()
async function readText($: EngineInterface, path: string): Promise<string | undefined> {
  try { const text = await $.fs.read(path); return typeof text === 'string' ? text : undefined } catch { return undefined }
}
/** This router's binding: legacy without the identity file, else the state of the bound runtime. Both are read on every call. */
export async function readManagedBinding($: EngineInterface): Promise<ManagedBinding> {
  let root = ''
  try { root = String($.plugin.root ?? '') } catch { root = '' }
  const identityText = (await readText($, `${root}/kairo-managed.json`)) ?? (root.includes('/kairo-managed/') ? '' : undefined)
  if (identityText === undefined) return { mode: 'legacy' }
  let base: string | undefined
  try { base = (await $.env.get('HARNESS_HOME')) || (await $.env.get('HOME')) } catch { base = undefined }
  return managedBinding(identityText, base ? await readText($, `${base}/.harness/managed/runtime.json`) : undefined)
}
async function reportManaged($: EngineInterface, binding: ManagedBinding): Promise<string> {
  const text = managedBindingReport(binding) ?? ''
  if (text && !managedReported.has(text)) {
    managedReported.add(text)
    try { await bounded(() => $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } })) } catch { /* the failed result still carries the report */ }
  }
  return text
}
/** Runs a Kairo CLI command: `kairo ARGS` (legacy) or `NODE CLI ARGS` (managed, valid). An invalid managed state runs nothing. */
async function runKairo($: EngineInterface, args: string[], init?: any): Promise<any> {
  const binding = await readManagedBinding($)
  if (binding.mode === 'legacy') return $.process.run(['kairo', ...args], init)
  if (binding.state === 'valid') return $.process.run([...binding.command, ...args], init)
  return { exitCode: 1, stdout: '', stderr: await reportManaged($, binding), timedOut: false }
}
/**
 * The delivery gate (L2 U5, MA55). One decision for every Claude Code path: the core `kairo team guard`, asked with the host facts only.
 * `delegated` is true exactly when the host event carries an agent id (a subagent call). The role comes from the host's own record of that
 * agent: `$.agent.list()` gives each subagent loop its `id` (the `agentId` its tool.call events carry) and the `type` it was spawned as. A
 * tool.call event carries `agentId` and no agent type (probed on Claude Code 2.1.341), so no agent type spelled on the event, in the prompt,
 * in the tool input or in the environment is read: they are caller text. An id the host does not list, lists twice, or cannot list is sent
 * without a type: the core then cannot establish its role and denies delivery.
 * The prefilter only decides when to ask the core. Delivery, opaque delivery candidates, and guarded descendant calls fail closed
 * if the core does not answer; ordinary top-level calls keep their baseline behavior. An explicit core denial always applies.
 */
// Opaque delivery remains fail-closed. These expressions only route candidates; the core owns the decision.
// Baseline text check, kept so the prefilter fails closed: git or gh followed by a delivery verb anywhere in the text (any launcher, trap, nested text) asks the core.
const deliverySuspect = /\b(?:git|gh)\b[\s\S]*\b(?:push|send-pack|http-push|api|pr|release)\b|\b(?:eval|base64|xargs)\b|delivery-?auth/
const deliveryUnreadable = /[`$\\]|\/\S*[*?[{]|\{[^\s{}]*[,.][^\s{}]*\}/
const deliveryVerb = /\b(?:push|send-pack|http-push|api|pr|release)\b/
const deliveryStorePath = /(?:^|\/)delivery-?auth(?:orization)?\.json(?:\/|$)/
const controlPlanePath = /(?:^|\/)(?:\.harness|authority\.key|admission-contract\.json|\.claude\/(?:plugins|settings\.json)|\.codex\/hooks\.json)(?:\/|$)/
const protectedPath = (path: string) => controlPlanePath.test(path) || deliveryStorePath.test(path)
const privilegedExecutable = /^(?:kairo|npx|pnpx|bunx|claude|codex|opencode|gemini|cursor-agent|eval)$/
const controlPlaneExecutable = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|sh|bash|zsh|dash|ksh|env|xargs|exec|source|cp|mv|rm|rmdir|ln|install|touch|mkdir|truncate|chmod|chown|chgrp|dd|rsync|scp|tar|zip|unzip|curl|wget|sed|patch|tee|grep|rg|find|ag|ack|ditto)$/
const shellExecutable = /^(?:sh|bash|zsh|dash|ksh)$/
const interpreter = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|lua|osascript|tclsh|awk|gawk)$/
const commandTextRunner = /^(?:ssh|rsh|slogin|mosh|su|runuser|doas|pkexec|tmux|screen|watch|script|at|parallel|batch)$/
const commandPrefix = /^(?:env|sudo|command|exec|nohup|nice|ionice|time|timeout|xargs|builtin|stdbuf|setsid|unbuffer|caffeinate|rtk|if|then|else|elif|while|until|do|!|\{)$/
const wrapperWithOptions = /^(?:env|sudo|command|exec|nohup|nice|ionice|time|timeout|xargs|builtin|stdbuf|setsid|unbuffer|caffeinate|rtk)$/
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/
const executableName = (value: string) => value.split('/').pop() ?? ''
const redirectToken = /^(?:[0-9]+)?(?:&?>>?|<>|<<-?|<)$/
export const GUARD_SCOPE = 'delivery'

/** Follow command positions and known wrappers, as the core does; ordinary argument text is not executable. */
function commandGuardSuspect(command: string, mode: 'delivery' | 'privileged' | 'delegated', depth = 0): boolean {
  if (depth > 8) return true
  const flat = command.replace(/['"\\]/g, '')
  if (mode === 'delivery' && (deliveryUnreadable.test(command) || deliverySuspect.test(flat))) return true
  const mentionsDelivery = /\b(?:git|gh)\b/.test(flat) && deliveryVerb.test(flat)
  const tokens = shellTokens(withoutHeredocs(command))
  if (mode === 'delegated' && tokens.some(token => redirectToken.test(token))) return true
  for (const segment of simpleCommands(tokens)) {
    const words = segment.filter((token, i) => !redirectToken.test(token) && !redirectToken.test(segment[i - 1] ?? '') &&
      !(/^\d+$/.test(token) && redirectToken.test(segment[i + 1] ?? '')))
      .map(token => word(token).replace(/\\(.)/g, '$1'))
    let wrapped = false
    let prefix = ''
    for (let i = 0; i < words.length; i++) {
      if (prefix === 'env' && /^(?:-u|--unset|-C|--chdir)$/.test(words[i])) { i++; continue }
      if (assignment.test(words[i]) || (wrapped && /^(?:-.*|\d+(?:\.\d+)?[smhd]?)$/.test(words[i]))) continue
      const exe = executableName(words[i])
      const args = words.slice(i + 1)
      const shell = shellExecutable.test(exe)
      const flagC = shell ? args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg)) : -1
      const shellCode = flagC >= 0 ? args[flagC + 1] : undefined
      if (shellCode !== undefined && commandGuardSuspect(shellCode, mode, depth + 1)) return true
      if (mode === 'delivery') {
        if (/^(?:eval|xargs|base64)$/.test(exe) || args.some(arg => deliveryStorePath.test(arg))) return true
        if (/^(?:git|gh)$/.test(exe) && deliveryVerb.test(args.join(' '))) return true
        // Wrapper flags can consume values or embed commands. Leave ambiguous delivery text to the core rather than treating it as inert.
        if (mentionsDelivery && (commandTextRunner.test(exe) || interpreter.test(exe) ||
            shell && shellCode === undefined || wrapperWithOptions.test(exe) && args.some(arg => arg.startsWith('-')))) return true
      } else {
        if (privilegedExecutable.test(exe)) return true
        if (/^(?:pnpm|npm|yarn|bun)$/.test(exe) && args.some(arg => /^(?:dlx|exec|x)$/.test(arg))) return true
        if (interpreter.test(exe) && args.some(arg => /^(?:kairo|cli)\.(?:[mc])?js$/.test(executableName(arg)))) return true
        // These programs can treat their operands as code; only they need a conservative text check.
        if ((commandTextRunner.test(exe) || shell && shellCode === undefined ||
             interpreter.test(exe) && (args.some(arg => /^-[A-Za-z]*[ecp]$|^--(?:eval|print)(?:=|$)/.test(arg)) || tokens.includes('|') || tokens.includes('<<')) ||
             exe === 'env' && args.some(arg => /^(?:-[A-Za-z]*S|--split-string)/.test(arg))) &&
            /\b(?:kairo|claude|codex|opencode|gemini|cursor-agent)\b|\.harness|authority\.key|admission-contract/.test(flat)) return true
        if (mode === 'delegated' && (controlPlaneExecutable.test(exe) || args.some(protectedPath))) return true
      }
      wrapped = commandPrefix.test(exe)
      if (!wrapped) break
      prefix = exe
      if (exe === 'rtk' && args[0] === 'proxy') i++
    }
  }
  return false
}
export function guardPrefilter(command: string | undefined, delegated = false): boolean {
  return command !== undefined && (commandGuardSuspect(command, 'delivery') || commandGuardSuspect(command, delegated ? 'delegated' : 'privileged'))
}

/** Send possible control-plane targets to the core, including writes through an existing symlink. */
async function pathSuspect(path: string, where: string | undefined, run?: PolicyPorts['run']): Promise<boolean> {
  if (!path) return false
  if (protectedPath(path) || /[$`*?[{~\\]/.test(path)) return true
  const rootPath = where?.startsWith('/') ? where : undefined
  if (!rootPath && /(?:^|\/)\.\.(?:\/|$)/.test(path)) return true
  if (rootPath && !insideRoot(path, rootPath, rootPath)) return true
  const absolute = path.startsWith('/') ? path : rootPath ? `${rootPath}/${path}` : undefined
  if (!absolute) return Boolean(run)
  if (!run) return false
  try {
    const target = await physicalPath(run, absolute)
    if (!target || protectedPath(target)) return true
    if (!rootPath || insideRoot(target, rootPath)) return false
    const root = await physicalPath(run, rootPath)
    return !root || !insideRoot(target, root)
  } catch { return true }
}
/** The type the host spawned the agent loop `agentId` as, from its own agent list; nothing when the host lists it zero times, twice, or fails. */
async function hostAgentType($: EngineInterface, agentId: string): Promise<string | undefined> {
  try {
    const listed = await bounded(() => $.agent.list(), 2000)
    const rows = Array.isArray(listed) ? listed.filter(row => row?.id === agentId) : []
    return rows.length === 1 ? nonEmpty(rows[0].type) : undefined
  } catch { return undefined }
}
async function deliveryGate($: EngineInterface, e: { command?: string, agentId?: string, cwd?: string, file_path?: string, notebook_path?: string, tool?: string, subagent_type?: string }, where: string | undefined, paths: string[] = [], force = false, claim?: (agent: string) => Handover | undefined): Promise<string | undefined> {
  const delegated = e.agentId !== undefined
  const agent = typeof e.agentId === 'string' && e.agentId ? await hostAgentType($, e.agentId) : undefined
  const command = typeof e.command === 'string' ? e.command : undefined
  const names = paths.some(path => deliveryStorePath.test(path))
  const deliverer = delegated && /deliverer/i.test(agent ?? '')
  const possibleDelivery = names || (command !== undefined && commandGuardSuspect(command, 'delivery'))
  if (!deliverer && !possibleDelivery && !force && (command === undefined || !commandGuardSuspect(command, delegated ? 'delegated' : 'privileged'))) return undefined
  // L2 U2: a child launch by a delegated agent names the agent it launches (the core denies every descendant launch). A delegated bridge command that presents a hand-over this session
  // stashed, unused and handed to this agent type, is bound (single use) before the core is asked: the core never trusts a digest by itself.
  const launched = e.tool === 'Agent' && typeof e.subagent_type === 'string' && e.subagent_type ? { agent: e.subagent_type } : {}
  const handover = delegated && agent && command !== undefined ? claim?.(agent) : undefined
  const payload = { host: 'claude-code', tool: e.tool ?? 'Bash', ...(command !== undefined ? { command } : {}), ...(paths.length ? { paths } : {}), ...launched, delegated,
    ...(agent ? { callerAgent: agent } : {}), ...(handover ? { handoverBound: true, ...(handover.contained ? { handoverContained: true } : {}) } : {}), ...(deliverer ? {} : { scope: GUARD_SCOPE }) }
  const place = nonEmpty(e.cwd) ?? where
  let decision: { allow?: unknown, reason?: unknown } | undefined
  let allowed = false
  try {
    const ran = await bounded(() => runKairo($, ['team', 'guard', '--json', ...(place ? ['--cwd', place] : [])], { timeoutMs: 5000, stdin: JSON.stringify(payload) }), 5500)
    if (!ran.timedOut) decision = JSON.parse(String(ran.stdout ?? ''))
    allowed = decision?.allow === true && ran.exitCode === 0
  } catch { decision = undefined }
  // The hand-over is consumed only by an allowed exec; a deny, timeout, failure or an allowed non-exec command (cat, ls) leaves it unused for the retry.
  if (handover) settleHandover(handover, allowed && /\bteam\s+exec\b/.test(command ?? ''))
  if (allowed) return undefined
  if (decision?.allow === false && typeof decision.reason === 'string' && decision.reason.trim()) return decision.reason
  if (decision?.allow !== false && !delegated && !possibleDelivery && !force) return undefined
  return 'Delivery denied: the Kairo team guard could not be reached, so no authorization can be proven.'
}
async function* spawnKairo($: EngineInterface, args: string[]): AsyncGenerator<any> {
  const binding = await readManagedBinding($)
  if (binding.mode === 'legacy') { yield* $.process.spawn({ argv: ['kairo', ...args] }); return }
  if (binding.state === 'valid') { yield* $.process.spawn({ argv: [...binding.command, ...args] }); return }
  yield { stream: 'stderr', text: await reportManaged($, binding) }
}

export const register: Register = (on, options = {}) => {
  let pacing: Pacing | undefined
  const checkpointGate = { busy: false }
  const suggestedHeads = new Set<string>()
  const decidingHeads = new Set<string>()
  let shownFingerprint: string | undefined
  let planRows: PlanRow[] = []
  const running = new Map<symbol, string>()
  // Cached in memory next to `running`: the Spinner hook runs every frame and must never do I/O.
  const spinning = new Map<symbol, string>()
  const background = new Map<string, (transcript?: string) => Promise<void>>()
  // agent_id -> transcript path from SubagentStop, so a finished foreground launch can find its own transcript.
  const finishedTranscripts = new Map<string, string>()
  // task+agent -> expiry of the hook's memory of an active-contract route response for a linked Reviewer (S100).
  const admissionState = new Map<string, number>()
  // Core-hook protocol state (kairo.launch-directive/v1): session id, bound project key, single-use attempts, cached restrictions.
  // Only used when the hook negotiates; reset with the session.
  let protocol: SessionState = newSessionState(newRandomId())
  const runningText = () => {
    const items = [...running.values()]
    return items.length ? items.slice(0, 3).join(' | ') + (items.length > 3 ? ` | +${items.length - 3} more` : '') : undefined
  }


  registerPane(on, (iso, now) => localReset(iso, now))
  // Tools running right now, newest last: the spinner names the tool instead of "Running a tool".
  const activeTools = new Map<symbol, string>()
  let orchestratorModel: string | undefined
  on('tool.call', async ($, e, next) => {
    const token = Symbol()
    activeTools.set(token, e.tool)
    try { return await next(e) } finally { activeTools.delete(token) }
  })
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    try {
      const first = spinning.values().next().value
      if (!spinnerModes.has(String(e.props.mode))) return next(e)
      const tool = [...activeTools.values()].at(-1)
      const running = e.props.mode === 'tool-use' && tool ? `Running ${tool}` : ''
      // With no delegation the orchestrator (this session) is the one working.
      const orchestrator = orchestratorModel ? `Orchestrator · ${orchestratorModel} (claude)` : ''
      const base = first ? first + (spinning.size > 1 ? ` +${spinning.size - 1}` : '')
        : [orchestrator, running].filter(Boolean).join(' — ')
      const critical = Object.entries(pacing?.providers ?? {}).filter(([, p]) => p.tier === 'CRITICAL').map(([name]) => `${name} CRITICAL`).join(', ')
      const message = [base, critical].filter(Boolean).join(' · ')
      // No random verb ("Sauteing") and no generic stage: an empty word draws only time and tokens.
      return next({ ...e, props: { ...e.props, word: '', message, ...(message ? {} : { suffix: '' }) } })
    } catch { /* Display only: the engine spinner stays as is. */ }
    return next(e)
  })
  let autoOpened = false
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!autoOpened && e.viewport?.isFullscreen === true) {
      autoOpened = true
      try { void $.ui.open({ id: PANE, title: 'Kairo' }).catch(() => {}) } catch { /* Surface cannot place a pane. */ }
    }
    return next(e)
  })
  on('command.run', { command: 'kairo-pane' }, async $ => {
    try {
      const panes = await $.ui.panes()
      if (panes.some(p => p.id === PANE)) { await $.ui.close({ id: PANE }); return { text: 'Kairo pane closed.' } }
      await $.ui.open({ id: PANE, title: 'Kairo' })
      return { text: 'Kairo pane opened.' }
    } catch { return { text: 'Kairo pane unavailable.' } }
  })

  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] as const) on('tool.call', { tool }, async ($, e, next) => {
    const target = tool === 'NotebookEdit' ? (e as { notebook_path?: string }).notebook_path : (e as { file_path?: string }).file_path
    // The delivery authorization store is never written by an agent or by the orchestrator: the core guard denies any write tool that names it.
    // L2 U2: a delegated agent's write that can reach the control plane (outside its working directory, climbing out of it, naming the Kairo home) is decided by the core too.
    const storeDenied = typeof target === 'string' && (deliveryStorePath.test(target) || (e.agentId !== undefined && await pathSuspect(target, nonEmpty((e as { cwd?: string }).cwd) ?? cwd, (argv, init) => $.process.run(argv, init))))
      ? await deliveryGate($, { ...(e as object), tool, command: undefined } as never, cwd, [target], true) : undefined
    if (storeDenied !== undefined) return { deny: storeDenied }
    if (e.agentId !== undefined) {
      if (tool !== 'NotebookEdit' && isRegistryPath((e as { file_path?: string }).file_path, cwd)) {
        return { deny: 'Register decisions through kairo decisions add; do not write docs/decisions/registry.json directly.' }
      }
      return next(e)
    }
    // The registry is denied to the main session in both modes on every structured edit path (NotebookEdit carries notebook_path),
    // before any policy read. The write scope is the cwd that THIS session recorded at its own main session start, never one a subagent
    // event or another main session set; a write whose session id is unknown or unrecorded has no scope and is denied.
    const file = tool === 'NotebookEdit' ? (e as { notebook_path?: string }).notebook_path : (e as { file_path?: string }).file_path
    const id = await sessionIdOf($, e)
    const scope = mainScopes.get(id)
    if (isRegistryPath(file, scope)) return { deny: orchestratorWriteDeny }
    // Claude Code's own auto-memory of this project is host-owned: the structured edit tools may write it (never NotebookEdit, never Bash).
    if (tool !== 'NotebookEdit' && await claudeMemoryWritePermits({ home: async () => { try { return await $.env.get('HOME') } catch { return undefined } }, configDir: async () => { try { return await $.env.get('CLAUDE_CONFIG_DIR') } catch { return undefined } }, run: (argv, init) => $.process.run(argv, init) }, scope, file)) return next(e)
    if (await directWritesAllowed($, scope, { path: file })) return next(e)
    return { deny: orchestratorWriteDeny }
  })
  // L2 U2: a delegated agent may not read the secrets of the control plane (authority.key, the delivery store): a read that can reach them is decided by the core.
  for (const tool of ['Read', 'Grep', 'Glob'] as const) on('tool.call', { tool }, async ($, e, next) => {
    const target = (e as { file_path?: string, path?: string }).file_path ?? (e as { path?: string }).path
    if (e.agentId !== undefined && typeof target === 'string' && await pathSuspect(target, nonEmpty((e as { cwd?: string }).cwd) ?? cwd)) {
      const denied = await deliveryGate($, { ...(e as object), tool, command: undefined } as never, cwd, [target], true)
      if (denied !== undefined) return { deny: denied }
    }
    return next(e)
  })
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId === undefined) {
      if (bashMatchesGuard(e.command, 'delivery')) return { deny: orchestratorDeliveryDeny }
      if (bashMatchesGuard(e.command, 'write')) return { deny: orchestratorWriteDeny }
      if (bashMatchesGuard(e.command, 'admission')) return { deny: orchestratorAdmissionDeny }
    }
    // Delivery is decided by the core for every caller, whatever the command spelling (env prefixes, wrappers, nested shells): the main session
    // and every subagent reach the same decision. Previous text guards above keep their own messages.
    const denied = await deliveryGate($, e as never, cwd, [], false, agent => typeof e.command === 'string' ? claimHandover(protocol, e.command, agent) : undefined)
    if (denied !== undefined) return { deny: denied }
    return next(e)
  })
  let cwd: string | undefined
  // Session id -> the cwd of that MAIN session (a session.start without an agentId): the one scope the write guard authorizes against for
  // writes of that session. Keyed per session, so a later main session start never replaces an earlier session's scope. Bounded.
  const mainScopes = new SessionScopes()
  let warned = false
  // Agent names whose "no route, launching unchanged" notice this session already showed: one notice per distinct agent name.
  const unroutedNoticed = new Set<string>()
  let traceFailures = 0
  let hydrationPending = false
  let firstPrompt = true
  // Agent name -> the model its definition runs, read from the file that launches.
  const ownModels = new Map<string, string>()
  // The version this process loaded; a reload re-runs register and reads it again.
  let loadedVersion: Promise<string | undefined> | undefined

  on('session.start', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId === undefined) {
      hydrationPending = true
      mainScopes.record(await sessionIdOf($, e), e.cwd)
    }
    cwd = e.cwd
    firstPrompt = true
    autoOpened = false
    try { await $.command.register({ name: 'kairo-pane', description: 'Toggle the Kairo pane' }) } catch { /* Optional UI. */ }
    await setPane($, { quota: [], quotaMeta: null, plan: [], running: [], verdicts: null })
    loadedVersion ??= readOwnVersion($)
    warned = false
    unroutedNoticed.clear()
    pacing = undefined
    running.clear()
    spinning.clear()
    background.clear()
    admissionState.clear()
    protocol = newSessionState(newRandomId())
    shownFingerprint = undefined
    planRows = []
    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    const finish = background.get(e.agent_id)
    background.delete(e.agent_id)
    if (typeof e.agent_transcript_path === 'string' && e.agent_transcript_path) {
      finishedTranscripts.set(e.agent_id, e.agent_transcript_path)
      if (finishedTranscripts.size > 200) finishedTranscripts.delete(finishedTranscripts.keys().next().value as string)
    }
    if (finish) { try { await finish(e.agent_transcript_path) } catch { /* Accounting must never block the host stop event. */ } }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    let brief: string | undefined
    if (hydrationPending && (e as { agentId?: string }).agentId === undefined) {
      try {
        const ran = await bounded(() => runKairo($, ['context', 'hydrate', '--host', 'claude-code', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000 }))
        if (!ran.timedOut && ran.exitCode === 0) {
          brief = ran.stdout.trim() || undefined
          hydrationPending = false
        }
      } catch { /* Keep pending so the next main prompt retries. */ }
    }
    const shouldOnboard = firstPrompt
    firstPrompt = false
    // The spinner hook runs every frame without I/O: read the main loop's model here.
    try { orchestratorModel = await $.session.model() } catch { /* Spinner then names no model. */ }
    let context: string | undefined
    let verdicts: string | null = null
    try {
      const ran = await bounded(() => runKairo($, [
        'team', 'verdict', '--pending', '--json', ...(cwd ? ['--cwd', cwd] : []),
      ], { timeoutMs: 2000 }))
      if (!ran.timedOut && ran.exitCode === 0) {
        const rows = JSON.parse(ran.stdout)
        if (Array.isArray(rows)) verdicts = verdictsLine(rows.length)
        if (Array.isArray(rows) && rows.length > 0) {
          context = pendingVerdictReminder(rows.length)
        }
      }
    } catch { /* Missing Kairo or accounting failures must not block prompts. */ }
    const snapshot = pacing = await readPacing($, cwd)
    loadedVersion ??= readOwnVersion($)
    const stale = await readStaleLoad($, loadedVersion, cwd)
    const graph = options.showCodeGraph !== false ? await codegraphContext($, e.text, cwd) : undefined
    const read = await readPlan($, cwd)
    const plan = read.plan
    let onboardingAsk: string | undefined
    if (!plan && shouldOnboard) {
      try {
        const ran = await bounded(() => runKairo($, [
          'team', 'onboarding', '--json', '--record-ask', ...(cwd ? ['--cwd', cwd] : []),
        ], { timeoutMs: 2000 }))
        if (!ran.timedOut && ran.exitCode === 0) {
          const onboarding = JSON.parse(ran.stdout)
          if (onboarding?.ok === true && ['not_git', 'no_team', 'default_team', 'suggested', 'stale'].includes(onboarding.state)
            && typeof onboarding.ask === 'string' && onboarding.ask.trim()) onboardingAsk = onboarding.ask
        }
      } catch { /* Onboarding advice must never block the prompt. */ }
    }
    const table = plan ? planTable(plan) : undefined
    // The pane is the one reader that may see a longer reason: same renderer, longer cut.
    const paneTable = plan ? planTable(plan, PANE_REASON_CHARS) : undefined
    await setPane($, {
      quota: snapshot ? quotaLines(snapshot, plan) : [],
      quotaMeta: snapshot ? { at: typeof snapshot.quotaObservedAt === 'string' ? snapshot.quotaObservedAt : null, stale: snapshot.stale === true } : null,
      plan: paneTable ? [...paneTable.split('\n'), ...noEligibleRoutes(plan!)]
        : read.state === 'none' ? [`${PLAN_NOT_CONFIGURED} (check: ${PLAN_DIAGNOSTIC})`] : [], verdicts,
    })
    if (plan && table) {
      planRows = plan.rows
      if (plan.fingerprint !== shownFingerprint && await notice($, table)) shownFingerprint = plan.fingerprint
    }
    const reminder = PLAN_REMINDER
    const planContext = table ? `${table}\n${PLAN_TABLE_SENTENCE}` : onboardingAsk ?? reminder
    const additions = [brief, stale, context, planContext, options.showContext !== false && snapshot ? pacingContext(snapshot, plan) : undefined, graph].filter((s): s is string => Boolean(s))
    return next(additions.length ? { ...e, context: [...(e.context ?? []), ...additions] } : e)
  })

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    // next includes the approval flow: never dispatch on a refusal or a teammate's pending request.
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError || (ran.result as { awaitingLeaderApproval?: boolean } | undefined)?.awaitingLeaderApproval) return ran
    const input = e as { planFilePath?: unknown, plan?: unknown }, result = (ran.result ?? {}) as { filePath?: unknown, plan?: unknown }
    const path = typeof input.planFilePath === 'string' && input.planFilePath ? input.planFilePath : typeof result.filePath === 'string' ? result.filePath : ''
    let plan: string | undefined
    if (path) plan = await $.fs.read(path).catch(() => undefined)
    if (plan === undefined) plan = typeof input.plan === 'string' ? input.plan : typeof result.plan === 'string' ? result.plan : ''
    const context = await dispatchContext($, plan, cwd)
    return context ? { ...ran, context: [...(ran.context ?? []), context] } : ran
  })

  // Before a compaction: the main conversation only, and never for the speculative precompute pass.
  on('session.compact', async ($, e, next) => {
    if (e.agentId === undefined && e.trigger !== 'precompute') {
      hydrationPending = true
      checkpoint($, checkpointGate, 'compact', cwd)
    }
    return next(e)
  })

  // Closed task: a Bash command that mentions a commit asks for a checkpoint; the CLI decides by HEAD whether one happened.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    const command = (e as { command?: unknown }).command
    if (typeof command === 'string' && /\bcommit\b/.test(command) && ran.deny === undefined) {
      checkpoint($, checkpointGate, 'commit', cwd, ['--command', command, '--json'], stdout => suggestFreshSession($, suggestedHeads, decidingHeads, stdout, cwd))
    }
    return ran
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    // L2 U2: delegation is centralized in the orchestrator: a subagent never launches a child. The core decides from the host-recorded type of the requester (every identified
    // descendant launch is denied); the top-level session is not asked and keeps the path below exactly as before.
    if ((e as { agentId?: string }).agentId !== undefined) {
      const refused = await deliveryGate($, { ...(e as object), tool: 'Agent', command: undefined } as never, cwd, [], true)
      if (refused !== undefined) return { deny: refused }
    }
    const trace = (build: () => Record<string, unknown>) => {
      const failed = () => {
        traceFailures++
        if ([1, 5, 25, 125].includes(traceFailures)) {
          try { $.ui.toast(`kairo-router: trace recording failed (${traceFailures} failures this session)`) } catch {}
        }
      }
      try {
        const payload = build()
        // Rows this session already failed to record are reported on the next row that does get through (T3, invariant D): a lost row
        // is never silence. The core stores only the count; it is a fact about loss and grants nothing.
        const reported = traceFailures > 0 ? { ...payload, persistence: { priorFailures: traceFailures } } : payload
        void bounded(() => runKairo($, ['team', 'record-trace', '--payload', JSON.stringify(reported), ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 2000 }))
          .then(result => { if (result.timedOut || result.exitCode !== 0) failed() }).catch(failed)
      } catch { failed() }
    }
    const newTraceId = newRandomId
    // Allocate before constructing a wrapper so hook and executor share identity. It is also this launch's attempt id.
    const launchTraceId = newTraceId()
    const location = cwd ? ['--cwd', cwd] : []
    const taskId = taskMarker(e.prompt)
    const clockNow = async (): Promise<number> => {
      try { const at = await $.clock.now(); if (typeof at === 'number' && Number.isFinite(at)) return at } catch { /* fall back to the process clock */ }
      return Date.now()
    }
    const gentleName = gentleActors.has(e.subagent_type ?? '')
    const admissionKey = taskId === undefined || !e.subagent_type ? undefined : `${taskId}\u0000${e.subagent_type}`
    // ---- Negotiated path (core-hook protocol). Declares facts, receives one directive, classifies, binds, never decides. ----
    type Negotiated = { kind: 'legacy' } | { kind: 'directive', directive: Directive } | { kind: 'deny', code: string, text: string, row: string, coverage?: string } | { kind: 'unchanged', row: string, detail: string, coverage?: string }
    const askCore = async (attemptKind: 'initial' | 'handover', attemptId: string, extra: { model?: string, handover?: { priorProvider: string, priorModel?: string, failureCategory: string, attempt: number, budget: number } } = {}): Promise<{ classified: Classified, now: number }> => {
      const now = await clockNow()
      const facts = launchFacts({ agent: e.subagent_type as string, originalProvider: agentProvider(e.subagent_type), model: extra.model, sessionId: protocol.sessionId, attemptId, taskId, prompt: e.prompt, attemptKind,
        handover: extra.handover, cached: cachedRestrictions(protocol, now) })
      let reply: Reply | undefined
      // The first read of a session (no directive learned yet) gets the cold budget; a read that does not answer inside its budget is
      // still a transport error, never an admission.
      const budget = routeReadBudget(protocol)
      try {
        reply = await bounded(() => runKairo($, ['team', 'route', '--agent', e.subagent_type as string, ...location, '--json', '--host', 'claude-code',
          '--launch-protocol', LAUNCH_DIRECTIVE_V1, '--launch-facts', JSON.stringify(facts)], { timeoutMs: budget.timeoutMs }), budget.boundMs)
      } catch (error) { reply = error instanceof BoundedTimeout ? { timedOut: true } : undefined }
      // The project key is the core's, asked once per session and only when a directive needs it. Without it no directive is accepted.
      if (protocol.projectKey === undefined && claimsDirective(reply)) {
        try { protocol.projectKey = projectKeyFromStatus(await bounded(() => runKairo($, ['team', 'admission', 'status', '--json', ...location, '--launch-protocol', LAUNCH_DIRECTIVE_V1], { timeoutMs: 2000 }))) } catch { /* stays unknown */ }
      }
      // Freshness is judged after the reply, with the clock as it is now, not as it was before the request.
      const answeredAt = await clockNow()
      return { classified: classifyReply(reply, protocol, { sessionId: protocol.sessionId, attemptId, now: answeredAt }, [LAUNCH_DIRECTIVE_V1], gentleName), now: answeredAt }
    }
    // No valid directive: stage 1 (local state S1 to S7) then stage 2 (rows X1 to X7), from facts this hook has. The file state comes
    // from the core's own read of the canonical contract (the hook cannot derive the project key), never from a path in the prompt.
    const snapshotVerdict = async (now: number) => {
      // Same precedence as the core's resolveHomeDir: HARNESS_HOME first, else HOME. An unresolvable base or an unreadable file is a doubt.
      let text: unknown
      try {
        const path = snapshotPath(await $.env.get('HARNESS_HOME'), await $.env.get('HOME'))
        if (path) text = await bounded(() => $.fs.read(path) as Promise<string>)
      } catch { text = undefined }
      return judgeSnapshot(text, { cwd, agent: e.subagent_type as string, now })
    }
    const resolveNegotiation = async (classified: Classified, now: number): Promise<Negotiated> => {
      if (classified.state === 'valid_directive') return { kind: 'directive', directive: classified.directive }
      if (classified.state === 'envelope_inactive') return { kind: 'legacy' }
      const olderCore = classified.state === 'protocol_unsupported'
      let status: Reply | undefined
      try { status = await bounded(() => runKairo($, ['team', 'admission', 'status', '--json', ...location, ...(olderCore ? [] : ['--launch-protocol', LAUNCH_DIRECTIVE_V1])], { timeoutMs: 2000 })) } catch { status = undefined }
      const state = stage1(classified.state, fileStateFromStatus(status, !olderCore), cachedDirectiveCurrent(protocol, now))
      // A launch the core already classified admission-bound for this task and agent stays a task-marked reviewer while that directive is current (it can only restrict).
      const reviewer = taskId !== undefined && ((e.subagent_type ?? '').startsWith('review-') || admissionRemembered(protocol, admissionKey, now))
      const known = restrictionKnown(protocol, agentProvider(e.subagent_type), now)
      const nativeLaunch = isNativeClaudeSubagent(e.subagent_type, gentleName)
      const row = stage2(state, reviewer, known, false, nativeLaunch)
      if (row.action === 'deny') return { kind: 'deny', code: row.code as string, text: transportDenial(row), row: row.row }
      // L7 (F2): the legacy route is for a wrapper and a gentle-ai actor here. A native Claude subagent reaches this point only without a valid directive and without a
      // valid contract_inactive envelope (an older core, a disabled contract next to a failed route, an incompatible negotiation): the same fail-closed row as X7 decides it,
      // so no legacy fallback launches it unverified.
      const native = isNativeClaudeSubagent(e.subagent_type, gentleName)
      if ((row.row === 'X1' || olderCore) && !native) return { kind: 'legacy' }
      if (native && (row.row === 'X1' || olderCore)) {
        const closed = stage2(state, reviewer, known, true)
        return { kind: 'deny', code: closed.code as string, text: `${transportDenial(closed)} [${classified.state}: ${classified.detail}]`, row: closed.row }
      }
      // Known-reviewer snapshot (S114): consulted only when nothing else decided, a task marker is present and the core could not even
      // answer the status query. It can only deny a known Reviewer; any doubt is X7, recorded as incomplete coverage and never as a denial.
      let coverage: string | undefined
      if (row.row === 'X7' && taskId !== undefined && e.subagent_type && !statusAnswered(status) && classified.state !== 'envelope_corrupt') {
        const verdict = await snapshotVerdict(now)
        if (verdict.kind === 'deny') {
          const snap = { row: 'XS' as const, action: 'deny' as const, code: 'ADMISSION_STATE_UNKNOWN', detail: verdict.detail }
          return { kind: 'deny', code: snap.code, text: transportDenial(snap), row: snap.row }
        }
        if (verdict.kind === 'incomplete') coverage = verdict.why
      }
      // L1: X7 fails closed for a native Claude subagent. The snapshot above can only add a denial (XS); nothing here, and no snapshot, authorizes
      // the launch: offline the hook cannot prove the subagent keeps the restrictions of its role. Wrappers and gentle-ai actors keep X7.
      if (row.row === 'X7') {
        const closed = stage2(state, reviewer, known, native)
        if (closed.action === 'deny') return { kind: 'deny', code: closed.code as string, text: `${transportDenial(closed)} [${classified.state}: ${classified.detail}]`, row: closed.row, ...(coverage ? { coverage } : {}) }
      }
      // The coverage reason travels as a structured field (T3.4), not as a prefix of the free-text detail.
      return { kind: 'unchanged', row: row.row, detail: `${classified.state} (${classified.detail}); ${row.detail}`, ...(coverage ? { coverage } : {}) }
    }
    const consume = (directive: Directive, attemptId: string, now: number) => {
      protocol.used.add(attemptId)
      // Attempt ids are fresh random values, so forgetting the oldest ones after a long session cannot make an old directive reusable: its window has long expired.
      if (protocol.used.size > 512) protocol.used.delete(protocol.used.values().next().value as string)
      learnDirective(protocol, directive, now)
      rememberAdmission(protocol, admissionKey, directive)
    }
    let proto: Negotiated | undefined
    // S122: the hook always negotiates V1. `launchProtocol` is only a test-controlled injection and can no longer opt a launch out: a core that
    // answers a valid contract_inactive envelope is the only way to the legacy route; a transport failure follows X1 to X7 and the snapshot.
    if (typeof e.subagent_type === 'string' && e.subagent_type) {
      const explicit = typeof e.model === 'string' && e.model && vendor(e.subagent_type) === 'claude' ? e.model : undefined
      const { classified, now } = await askCore('initial', launchTraceId, { model: explicit })
      proto = await resolveNegotiation(classified, now)
      if (proto.kind === 'directive') consume(proto.directive, launchTraceId, now)
    }
    const directed = proto?.kind === 'directive' || proto?.kind === 'unchanged'
    // T3.1: the facts of the directive and what became of it, as explicit fields. They are declarations, never proof of enforcement.
    const directiveBlock = (): Record<string, unknown> => proto?.kind === 'directive' ? { directive: { id: proto.directive.id, protocolVersion: proto.directive.stamps.protocolVersion, row: proto.directive.row,
      action: proto.directive.action, reasonCode: proto.directive.reasonCode, traceClass: proto.directive.traceClass, credit: proto.directive.credit, attemptId: proto.directive.stamps.attemptId,
      identityState: proto.directive.identity.state,
      // L7 (F3): the admission fact travels explicitly, from the core's own directive; the trace never infers it from identityState.
      admissionBound: proto.directive.identity.admissionBound === true, activation: proto.directive.activation,
      ...(proto.directive.qualification.reason ? { qualificationReason: proto.directive.qualification.reason } : {}),
      ...(proto.directive.row === 'P12u' && proto.directive.target?.containment ? { containment: proto.directive.target.containment } : {}) } } : {}
    type Application = { result: 'applied' | 'denied_by_host' | 'refused_invalid' | 'transport', row?: string, reason?: string }
    let application: Application | undefined
    const denyTrace = (code: string, text: string, applied?: Application, coverage?: string) => trace(() => ({ source: 'hook', agent: e.subagent_type, taskId, admissionContract: 1, routingDecision: { kind: 'denied', code, reason: text },
      effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing, ...directiveBlock(), ...(applied ? { application: applied } : {}), ...(coverage ? { coverage: { code: COVERAGE_INCOMPLETE, reason: coverage } } : {}) }))
    if (proto?.kind === 'deny') { denyTrace(proto.code, proto.text, { result: 'transport', row: proto.row }, proto.coverage); return { deny: proto.text } }
    // L7: a P17 that converts what would have been a keep for a contained role is applied where that keep would have launched (below, after name enforcement and billing), so a
    // more specific denial that already applied to this launch keeps its own code and text. Every other directive denial is applied here, first, as before.
    // Only for a launch that reaches the apply block below: a gentle-ai actor passes through earlier, so its denial is always applied here.
    const convertedKeep = proto?.kind === 'directive' && proto.directive.row === 'P17' && proto.directive.qualification.reason === CONTAINED_ROUTE_UNAVAILABLE && !gentleName
    if (proto?.kind === 'directive' && proto.directive.action === 'deny' && !convertedKeep) {
      const applied = applyDirective(proto.directive, e, () => undefined)
      if (applied.action === 'deny') { denyTrace(applied.code, applied.text, { result: 'denied_by_host', row: proto.directive.row }); return { deny: applied.text } }
    }
    // Billing (Model Intelligence slice 1, L8 and L10): before any other step, the core (kairo team check-agent) decides the billing of the
    // model this launch would run: the explicit model, else the definition's model, else the inherited session model. It runs for every
    // Agent launch: gentle-ai actors, Claude Code helper agents, a launch without subagent_type, and with name enforcement off. A blocked
    // model is denied, never replaced by another one; a launch that names a model is not started while the verdict is unusable.
    const explicitModel = typeof e.model === 'string' && e.model ? e.model : undefined
    // An inherited launch runs the parent conversation model: the core reads it from the exact parent message of this call (L11).
    const parent = await parentCall($, e)
    const verdict = await agentLaunchVerdict($, e.subagent_type, cwd, explicitModel, parent, launchTraceId, gentleName ? undefined : taskId)
    // The agent's own definition as the host loads it (the project's agents before the user's): the model it names, for launch labels.
    if (e.subagent_type) {
      ownModels.delete(e.subagent_type)
      try {
        const home = await $.env.get('HOME')
        for (const dir of [cwd ? `${cwd}/.claude/agents` : undefined, home ? `${home}/.claude/agents` : undefined]) {
          if (!dir) continue
          const text = await $.fs.read(`${dir}/${e.subagent_type}.md`).catch(() => undefined)
          if (typeof text !== 'string') continue
          const own = modelFromAgentDefinition(text, vendor(e.subagent_type) !== 'claude')
          if (own) ownModels.set(e.subagent_type, own)
          break
        }
      } catch { /* An unreadable definition leaves the model unconfirmed. */ }
    }
    const billingDeny = (text: string, diagnostic?: Record<string, unknown>) => {
      // A billing denial that carries the core's parent-lookup facts records them with the hook's own (pathSource and three booleans): metadata only, never the transcript path.
      trace(() => ({ source: 'hook', agent: e.subagent_type, routingDecision: { kind: 'denied', reason: text }, effectiveLaunch: { evidence: 'unknown' },
        ...(diagnostic ? { parentDiagnostic: { ...diagnostic, ...parent.facts } } : {}) }))
      return { deny: text }
    }
    // L12: without a usable verdict the effective model and its billing are unverified, so every governed launch is denied, with or
    // without a model, gentle-ai actors and host helpers included. Never retried without a flag, never allowed by default.
    if (verdict.unavailable) return billingDeny(availabilityDenial(verdict.unavailable))
    if (verdict.billing) return billingDeny(verdict.billing, verdict.diagnostic)
    // A gentle-ai name keeps its unchanged pass-through (S97 OD-U-4): no routing, no rewrite, no accounting. The name is an
    // unauthenticated claim, so the one fire-and-forget trace row says so: governance observable, no credit, no Reviewer status.
    // With a directive the core already applied P3 to P12g (never a redirect); the launch is still the unchanged input. Only billing
    // (above) applies to it; name enforcement does not.
    if (gentleName) {
      // Stage 02 Unit 6: the unrouted pass-through has no route that fixes the model it runs, so it cannot carry a launch grant.
      if (verdict.authorityRequired) return billingDeny(`Kairo launch authority is active for this project and the unchanged gentle-ai pass-through of ${e.subagent_type} is not routed, so it cannot carry a launch grant; nothing was launched.`)
      trace(() => ({ source: 'hook', agent: e.subagent_type, taskId: taskMarker(e.prompt), nameClaim: true,
        routingDecision: { kind: 'caller_selected', code: proto?.kind === 'directive' ? proto.directive.reasonCode : 'GENTLE_NAME_CLAIM',
          reason: proto?.kind === 'directive' ? `directive ${proto.directive.row}: launched unchanged, no credit` : 'unauthenticated gentle-ai name claim; launched unchanged, not routed, no credit' },
        effectiveLaunch: { agent: e.subagent_type, provider: vendor(e.subagent_type ?? ''), evidence: 'unknown' },
        ...directiveBlock(), ...(proto?.kind === 'directive' ? { application: { result: 'applied', row: proto.directive.row } } : {}) }))
      return next(e)
    }
    // Name enforcement (the plugin option enforceAgents): only Kairo-routable agents may launch.
    if (options.enforceAgents !== false && verdict.denial) return billingDeny(verdict.denial)
    const toast = (text: string) => {
      try { $.ui.toast(`kairo-router: ${text}`) } catch { /* Notifications must not block work. */ }
    }
    const taskArgs = taskId === undefined ? [] : [`--task-id=${taskId}`]
    // Hook-held admission memory (S100). Keyed by task and agent; filled only from an active-contract route response that
    // names a linked Reviewer, so nothing from the prompt or the model can create it.
    const stateKey = taskId === undefined || !e.subagent_type ? undefined : `${taskId}\u0000${e.subagent_type}`
    const noteAdmission = async (body: any) => {
      if (!stateKey) return
      const linkedReviewer = body.admissionContract === 'active' && body.taskId === taskId && Array.isArray(body.excludedProviders)
      if (!linkedReviewer) { admissionState.delete(stateKey); return }
      admissionState.set(stateKey, (await clockNow()) + ADMISSION_STATE_TTL_MS)
      if (admissionState.size > 64) admissionState.delete(admissionState.keys().next().value as string)
    }
    // The last route answer that parsed as an object; empty when the read failed, timed out or was invalid.
    let reply: { body?: any } = {}
    let rawRoute: any
    // The role of the core directive the hook applied: the core decided this very launch and named the role (S10 trusted identity `core_directive`).
    let directiveRole: string | undefined
    let routeError: string | undefined
    const readRoute = async (provider?: string): Promise<Route> => {
      if (!e.subagent_type) throw new Error('Agent has no subagent_type')
      const ran = await bounded(() => runKairo($, [
        'team', 'route', '--agent', e.subagent_type, ...location, '--json', '--host', 'claude-code', ...(provider ? ['--provider', provider] : []),
        // The capability only declares that this hook can honor admission; the core decides from its own project file.
        ...taskArgs, '--admission-contract', '1',
      ], { timeoutMs: 2000 }))
      reply = {}
      if (ran.timedOut) throw new Error('route timed out')
      if (ran.exitCode !== 0) throw new Error(`route exited ${ran.exitCode}: ${ran.stdout || ran.stderr}`)
      const route = JSON.parse(ran.stdout)
      if (route && typeof route === 'object' && !Array.isArray(route)) { reply = { body: route }; await noteAdmission(route) }
      rawRoute = route
      if (route?.decision !== 'ROUTED') throw new Error(route?.why ?? route?.message ?? 'route unavailable')
      if (provider && route.provider !== provider) throw new Error('forced provider unavailable')
      return route
    }
    const canLaunch = (route: Route) => typeof route.provider === 'string' && route.provider.length > 0
      && typeof route.targetModel === 'string' && route.targetModel.length > 0
    // Compare the decided route with the definition as the host loads it unless the hook composed the bridge itself.
    // Other trusted identities still attest unreadable definitions only; they do not override a readable mismatch.
    let composedTransport = false
    const dispatchRefusal = async (selected: Route, launchedName: string): Promise<{ code: string, text: string } | undefined> => {
      let text: string | undefined
      if (!composedTransport) try {
        const home = await $.env.get('HOME')
        for (const dir of [cwd ? `${cwd}/.claude/agents` : undefined, home ? `${home}/.claude/agents` : undefined]) {
          if (!dir) continue
          const read = await $.fs.read(`${dir}/${launchedName}.md`).catch(() => undefined)
          if (typeof read !== 'string') continue
          text = read
          break
        }
      } catch { /* An unreadable definition is judged as unreadable. */ }
      const trustedIdentity = composedTransport ? 'composed_transport' : selected.targetAgent === launchedName || (typeof rawRoute?.targetAgent === 'string' && rawRoute.targetAgent === launchedName) ? 'core_mapped_agent' : typeof rawRoute?.role === 'string' && rawRoute.role.length > 0 && rawRoute.decision === 'ROUTED' && launchedName === e.subagent_type ? 'core_resolved_role' : directiveRole !== undefined && launchedName === e.subagent_type ? 'core_directive' : null
      const verdict = launchConformance({ scope: launchScope({ decided: true, governedParent: taskId !== undefined }), route: { provider: selected.provider, model: selected.targetModel }, name: launchedName, dispatch: agentDefinitionDispatch(launchedName, text), trustedIdentity })
      return verdict.allow ? undefined : { code: verdict.code, text: `Kairo denied this launch (${verdict.code}): the route authorized ${selected.provider}/${selected.targetModel}, but ${verdict.reason}. Nothing was launched and no model or agent was substituted; launch through the Kairo transport for the authorized provider, or ask Kairo for a route this agent can run.` }
    }
    // L2 U1: the data hand-over of a transport wrapper task (`kairo team task-stash`, see launch-protocol.ts). Returns the launch with the hand-over lines, the launch unchanged when it is
    // not a hook-built wrapper prompt, or the denial text when the task could not be handed over.
    const handOverTask = async (launched: typeof e, redirected = false): Promise<typeof e | string> => {
      const transport = TRANSPORT_AGENT_NAME.test(launched.subagent_type ?? '')
      const split = transport ? splitBridgePrompt(launched.prompt) : undefined
      const refuse = (why: string) => `Kairo could not hand the task of ${launched.subagent_type} over as data (${why}); nothing was launched, and the task is never re-typed by the wrapper.`
      // S10 (R1): a launch the hook redirected to a transport carries a hook-built prompt; one that does not parse is never launched with a task the wrapper would have to type.
      if (!split) return redirected && transport ? refuse('the redirected wrapper prompt is not the one the hook built') : launched
      try {
        const ran = await bounded(() => runKairo($, ['team', 'task-stash', '--provider', routeLine(split.route, 'provider') ?? '', '--model', routeLine(split.route, 'model') ?? '', ...(routeLine(split.route, 'effort') ? ['--effort', routeLine(split.route, 'effort')!] : [])], { timeoutMs: 2000, stdin: split.task }))
        const result = TASK_RESULT.exec(typeof ran.stdout === 'string' ? ran.stdout.trim() : '')
        if (ran.timedOut || ran.exitCode !== 0 || !result) return refuse(ran.timedOut ? 'timed out' : `the hand-over process exited ${ran.exitCode}`)
        // L2 U2: the session binds the digest to this launch (agent type, provider, contained P12 or not); a bridge exec is allowed only for a digest recorded here, once.
        rememberHandover(protocol, result[1], { provider: routeLine(split.route, 'provider') ?? '', agentType: launched.subagent_type ?? '', contained: launched.subagent_type === CLAUDE_TRANSPORT && redirected })
        return { ...launched, prompt: withTaskHandover(split, result[2], result[1]) }
      } catch (error) { return refuse(error instanceof Error ? error.message : String(error)) }
    }
    // A catalog agent that already runs on the route's provider stays in place;
    // only a provider change needs a transport wrapper.
    // Only while the route's model is the model that agent actually runs: a fixed-model agent
    // must never stand in for a different model the route chose.
    // G1 correction: a launched hand-built provider agent (a definition that runs `codex exec` with a model and an effort of its own) is never kept,
    // even when its pinned model equals the routed one: its effort and its output files are its own, so the launch would not be the governed one.
    // Every non-Claude route runs through the transport bridge with the route's model, provider, effort, role and execution id.
    const keepsAgent = (_route: Route, _launched = e.subagent_type) => false
    // L2 T6b (L17), simplified (L2 U2 batch 2): the uncontained `kairo-claude` transport is disabled. A routed Claude model the Agent tool cannot name throws UnrepresentableModel:
    // no path keeps the agent file's model or the session model when the route selected another one. A contained route (P12) still runs through the transport, with a hand-over the
    // session binds.
    const needsTransport = (route: Route) => route.provider === 'claude' && !(typeof route.containment === 'string' && route.containment.length > 0) && !claudeModelAlias(route.targetModel)
    const claudeTransportFor = async (route: Route): Promise<boolean> => {
      if (!needsTransport(route)) return false
      let why: string
      if (route.launchTransport === CLAUDE_TRANSPORT) {
        const verdict = await agentVerdict($, CLAUDE_TRANSPORT, cwd)
        why = verdict.allowed ? `the uncontained ${CLAUDE_TRANSPORT} transport is disabled; only the contained route runs through it`
          : `${CLAUDE_TRANSPORT} is not allowed${verdict.reason ? ` (${oneLineReason(verdict.reason, 160)})` : ' (the core gave no allow verdict)'}`
      } else if (typeof route.launchTransportRefusal === 'string' && route.launchTransportRefusal.trim()) why = oneLineReason(route.launchTransportRefusal, 160)
      else why = `the core names no authorized ${CLAUDE_TRANSPORT} transport for this role (it is not installed, or the role may not launch through one)`
      throw new UnrepresentableModel(route.provider, route.targetModel, why)
    }
    const routedInput = (route: Route, executionId: string, prompt = e.prompt, launched = e.subagent_type, viaTransport = false) => {
      // L1: a contained Claude redirect runs through the kairo-claude wrapper (team exec under srt), so the wrapper carries the model in its metadata
      // and the Agent tool gets no model alias of its own. L2 T6b: so does an uncontained route whose model has no alias (claudeTransportFor decided).
      const contained = route.provider === 'claude' && typeof route.containment === 'string' && route.containment.length > 0
      const throughTransport = contained || (route.provider === 'claude' && viaTransport)
      const claudeAlias = route.provider === 'claude' && !throughTransport ? claudeModelAlias(route.targetModel) : undefined
      // Defensive: a Claude route with neither an alias nor the transport never reaches the Agent tool with the file's model.
      if (route.provider === 'claude' && !throughTransport && !claudeAlias) throw new UnrepresentableModel(route.provider, route.targetModel, 'no transport was resolved for it')
      const { model: _own, ...rest } = e
      const mappedAgent = typeof route.targetAgent === 'string' && route.targetAgent.length > 0
      // A route whose mapped agent is the governed transport bridge itself (an official seat on Codex) is a wrapper launch like any unmapped one.
      const bridgeTarget = mappedAgent && /^kairo-(codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/.test(route.targetAgent as string)
      const wrapper = throughTransport || (route.provider !== 'claude' && (bridgeTarget || (!mappedAgent && !keepsAgent(route, launched))))
      composedTransport = wrapper
      return {
        ...(route.provider === 'claude' ? rest : e),
        ...(throughTransport ? { subagent_type: CLAUDE_TRANSPORT } : mappedAgent ? { subagent_type: route.targetAgent } : wrapper ? { subagent_type: `kairo-${route.provider}` } : {}),
        // A directive redirect for a task-marked launch also names the role the core resolved: team exec decides this launch again and needs it.
        // G1: the governed identity of the launch travels as metadata lines the transport wrapper reads, never as a default of its own: the model,
        // the provider that wrapper serves, the effort the route chose (only a valid token, only when the route names one), the role the route
        // resolved (with or without a task id: a delegation without a task keeps its role, so exec binds provider, model and effort to the route's
        // authority instead of running unbound) and the execution id. `team exec` binds the model and effort again to the route's effective authority.
        prompt: wrapper ? `${bridgeMetadata({ model: route.targetModel, provider: route.provider, effort: route.effort, role: route.forwardRole ?? (typeof route.role === 'string' && route.role.length > 0 ? route.role : undefined), executionId })}${prompt ?? ''}` : prompt,
        ...(claudeAlias ? { model: claudeAlias } : {}),
      }
    }
    // Transport wrappers are not catalog agents. Attribute their work to the
    // original role identity so ledger validation and exhaustion handover work.
    const accountingAgent = (_route: Route, launchedName: string) =>
      launchedName.startsWith('kairo-') ? e.subagent_type : launchedName
    // L2 T6b follow-up (L26): the native Agent tool has no effort field, so an alias launch cannot carry the effort its route named. The request is recorded as
    // requested and NOT applied (never as applied); the transport carries the effort in its metadata and `team exec` is what binds and records it. Whether an
    // effort is mandatory (a transport or another route is then required) is a selector decision deferred to L6: no field for it exists here.
    const requestedNativeEffort = (route: Route | undefined, alias: string | undefined): string | undefined =>
      route?.provider === 'claude' && alias && typeof route.effort === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(route.effort) ? route.effort : undefined
    // The alias the Agent tool received; it never proves a version.
    const aliasOf = (route: Route, launched: { model?: unknown }) => route.provider === 'claude' && typeof launched.model === 'string' && launched.model ? launched.model : undefined
    const recordLaunch = (route: Route, name: string, executionId: string, alias?: string, classArgs: string[] = []) => {
      // Launch accounting must never delay or deny an Agent launch.
      try {
        // S117 F2: the launch is attempted either way; the ledger write is judged by its exit code. A failed one is counted into the same
        // persisted loss marker as a failed trace write (reported on the next row) and communicated; it never stops the launch, is never
        // treated as a persisted row and never earns credit.
        const lost = () => {
          traceFailures++
          if ([1, 5, 25, 125].includes(traceFailures)) {
            try { $.ui.toast(`kairo-router: ledger recording failed (${traceFailures} recording failures this session)`) } catch {}
          }
        }
        void bounded(() => runKairo($, [
          'team', 'record-launch', '--agent', accountingAgent(route, name),
          '--adapter', route.provider, '--model', route.targetModel, '--track-identity',
          ...(alias ? ['--dispatched-alias', alias] : []), ...(requestedNativeEffort(route, alias) ? ['--requested-effort', requestedNativeEffort(route, alias)!, '--effort-applied', 'false'] : []), ...classArgs, ...taskArgs, '--execution-id', executionId, ...location,
        ], { timeoutMs: 2000 })).then(result => { if (result.timedOut || result.exitCode !== 0) lost() }).catch(lost)
      } catch { /* Synchronous process failures must also stay silent. */ }
    }
    const recordOutcome = async (route: Route, name: string, executionId: string, status: string, reason?: string, identity?: { alias?: string, observed?: string[] }) => {
      const ran = await bounded(() => runKairo($, [
        'team', 'record-outcome', '--agent', accountingAgent(route, name),
        '--adapter', route.provider, '--model', route.targetModel, '--status', status,
        ...(reason ? ['--reason', reason] : []), '--track-identity',
        ...(identity?.alias ? ['--dispatched-alias', identity.alias] : []),
        ...(identity?.observed?.length ? ['--observed-model', identity.observed.join(',')] : []), ...taskArgs, '--execution-id', executionId, ...location,
      ], { timeoutMs: 2000 }))
      if (ran.timedOut || ran.exitCode !== 0) throw new Error('could not record outcome')
    }
    const detectExhaustion = async (result: unknown, route: Route) => {
      const info = exitInfo(result)
      const ran = await bounded(() => runKairo($, [
        'team', 'detect-exhaustion', '--text', resultText(result), '--adapter', route.provider,
        ...(typeof info.exitCode === 'number' ? ['--exit-code', String(info.exitCode)] : []),
      ], { timeoutMs: 2000 }))
      if (ran.timedOut || ran.exitCode !== 0) throw new Error('exhaustion detection unavailable')
      const detected = JSON.parse(ran.stdout)
      if (detected !== null && (typeof detected?.provider !== 'string' || typeof detected?.reason !== 'string')) {
        throw new Error('invalid exhaustion detection result')
      }
      return detected as { provider: string, reason: string } | null
    }
    // Refresh only after a prompt established pacing; an unavailable command
    // leaves the existing project route and launch path intact.
    if (pacing) pacing = await readPacing($, cwd)
    /**
     * A denial needs evidence (S100): an active-contract Router answer, or fresh hook-held state when the read failed.
     * Everything else, including an inactive, stale or missing answer and a prompt statement, leaves the legacy launch.
     */
    const admissionRefusal = async (reaching?: string): Promise<{ code: string, text: string } | undefined> => {
      const deny = (code: string, detail: string) => ({ code, text: `Kairo admission denied this launch (${code}): ${detail}` })
      const body = reply.body
      if (body) {
        if (body.admissionContract !== 'active') return undefined
        const decision = typeof body.decision === 'string' ? body.decision : 'unknown'
        const linkedReviewer = taskId !== undefined && body.taskId === taskId && Array.isArray(body.excludedProviders)
        if (linkedReviewer || decision === 'WAIT_FOR_AVAILABLE_PROVIDER') {
          return deny(decision, typeof body.why === 'string' && body.why ? body.why : 'the Router found no eligible provider')
        }
        const provider = reaching ?? agentProvider(e.subagent_type)
        if (Array.isArray(body.exhaustedProviders) && body.exhaustedProviders.includes(provider)) {
          return deny('EXHAUSTED_PROVIDER', `the Router confirmed ${provider} exhausted and routed no eligible alternative`)
        }
        return undefined
      }
      const until = stateKey ? admissionState.get(stateKey) : undefined
      if (until !== undefined && until > await clockNow()) {
        return deny('ADMISSION_UNAVAILABLE', 'the Router could not be read now, and this Reviewer cannot be admitted for its task without a current decision; retry shortly')
      }
      return undefined
    }
    let route: Route | undefined
    let input = e
    // The provider the launch would reach when the route attempt fails after naming one.
    let intended: string | undefined
    // A launch target from a directive. The route-shaped record only feeds the shared launch plumbing (wrapper, alias, accounting).
    const routeOf = (target: Target): Route => ({ decision: 'ROUTED', provider: target.provider, targetAgent: target.agent ?? undefined, targetModel: target.model ?? '', ...(typeof target.effort === 'string' && target.effort ? { effort: target.effort } : {}), ...(target.role ? { forwardRole: target.role } : {}), ...(target.containment ? { containment: target.containment } : {}), ...(target.agentRedirect ? { agentRedirect: target.agentRedirect } : {}) })
    // The launch that realizes EXACTLY the target provider and model, or undefined: no other model runs for convenience.
    const directiveInput = (target: Target, executionId: string, prompt = e.prompt) => {
      const wanted = routeOf(target)
      if (!canLaunch(wanted) || (wanted.provider === 'claude' && !claudeModelAlias(wanted.targetModel))) return undefined
      return routedInput(wanted, executionId, prompt)
    }
    // Expiry is judged again immediately before the launch changes: a directive that expired on the way here authorizes nothing.
    const staleAtApply = proto?.kind === 'directive' && Date.parse(proto.directive.stamps.expiresAt) <= await clockNow()
    if (proto?.kind === 'directive' && staleAtApply) {
      const again = await resolveNegotiation({ state: 'malformed', detail: 'directive expired before it was applied' }, await clockNow())
      application = { result: 'refused_invalid', row: proto.directive.row, reason: 'directive expired before it was applied' }
      if (again.kind === 'deny') { denyTrace(again.code, again.text, application); return { deny: again.text } }
      routeError = 'directive expired before it was applied; launched unchanged, no credit'
    } else if (proto?.kind === 'directive') {
      const applied = applyDirective(proto.directive, e, target => directiveInput(target, launchTraceId))
      if (applied.action === 'deny') { denyTrace(applied.code, applied.text, { result: applied.code === 'TARGET_UNREPRESENTABLE' ? 'refused_invalid' : 'denied_by_host', row: proto.directive.row }); return { deny: applied.text } }
      application = { result: 'applied', row: proto.directive.row }
      if (applied.action === 'redirect') {
        route = routeOf(applied.target); input = applied.input
        directiveRole = typeof applied.target.role === 'string' && applied.target.role ? applied.target.role : undefined
        // L2 S15: a directive target that carries the core's redirect record gets its one sentence in the trace (selection reason), as the legacy route's `why` does; the trace row also
        // carries the directive's attempt id, so the record is correlated with the authorized attempt, and the launch writes exactly one row.
        rawRoute = { decision: proto.directive.reasonCode, provider: route.provider, targetModel: route.targetModel, why: `directive ${proto.directive.row}${route.agentRedirect?.state === 'redirected' && route.agentRedirect.note ? `; ${route.agentRedirect.note}` : ''}` }
      }
      else routeError = `directive ${proto.directive.row} ${proto.directive.reasonCode}: launched unchanged, no credit`
    } else if (proto?.kind === 'unchanged') {
      routeError = `${proto.row}: ${proto.detail}`
      application = { result: 'transport', row: proto.row }
      if (!warned) { warned = true; toast(`${proto.row}: ${proto.coverage ? `${COVERAGE_INCOMPLETE} (${proto.coverage}): ` : ''}${proto.detail}`) }
    }
    if (!directed) try {
      let selected: Route | undefined
      // The orchestrator's explicit Claude model wins while the route's pool shows it is qualified and eligible.
      if (typeof e.model === 'string' && e.model && vendor(e.subagent_type!) === 'claude') {
        const first = await readRoute()
        const verdict = explicitModelVerdict(e.model, first)
        if (verdict?.keep) {
          selected = { ...first, provider: 'claude', targetAgent: undefined, targetModel: e.model }
        } else {
          selected = first
          if (verdict && !verdict.keep && (verdict.reason === 'price-band' || verdict.reason === 'excluded-provider')) toast(verdict.why)
        }
      }
      if (!selected) selected = await readRoute()
      if (!canLaunch(selected)) throw new Error('route has no launchable provider model')
      if (selected.provider === 'claude' && selected.containment === undefined && isNativeClaudeSubagent(e.subagent_type, gentleName)) throw new Error('the route does not state the containment of its role')
      if (gentleActors.has(selected.targetAgent ?? '')) throw new Error('gentle-ai actor is not a work route')
      // A route that lists its own provider as excluded or confirmed exhausted is inconsistent: never launch it (S100).
      intended = selected.provider
      if (selected.excludedProviders?.includes(selected.provider) || selected.exhaustedProviders?.includes(selected.provider)) throw new Error(`route selected ${selected.provider}, which the Router lists as unavailable for this launch`)
      const kept = keepsAgent(selected, e.subagent_type)
      input = routedInput(selected, launchTraceId, undefined, undefined, await claudeTransportFor(selected))
      const downgrade = !e.model && selected.provider === 'claude' && constrained(pacing?.providers.claude) && /opus/i.test(input.model ?? '') ? 'sonnet' : undefined
      if (downgrade) input = { ...input, model: downgrade }
      // A kept hand-built provider agent fixes its own model; record that, not the route's choice.
      route = { ...selected, ...(downgrade ? { targetModel: downgrade } : kept ? { targetModel: ownModels.get(e.subagent_type!) ?? 'agent-own' } : {}) }
    } catch (error) {
      // L2 T6b (L17): a routed Claude model that cannot be sent exactly is denied here, for every launching name, never launched with the file model or by toast.
      if (error instanceof UnrepresentableModel) {
        trace(() => ({ source: 'hook', role: rawRoute?.role, agent: e.subagent_type, taskId, admissionContract: 1, selectedProvider: error.provider, selectedModel: error.model,
          routingDecision: { kind: 'denied', code: 'MODEL_UNREPRESENTABLE', reason: error.message }, effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
        return { deny: error.message }
      }
      routeError = error instanceof Error ? error.message : String(error)
      const refusal = await admissionRefusal(intended)
      if (refusal) {
        trace(() => ({ source: 'hook', role: reply.body?.role, agent: e.subagent_type, taskId, admissionContract: 1, routingDecision: { kind: 'denied', code: refusal.code, reason: refusal.text },
          effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
        return { deny: refusal.text }
      }
      // L13 (R1, owner decision L10 "Enforce now"): the legacy route is the only evidence left for a launch with no directive. For a native Claude subagent every outcome that is not a valid ROUTED
      // answer establishing an applicable launch (an error or WAIT decision, a nonzero exit, a timeout, a malformed target, a route that states no containment) fails closed exactly like X7: it is
      // never launched unchanged. Wrappers and gentle-ai actors are never affected.
      if (isNativeClaudeSubagent(e.subagent_type, gentleName)) {
        const closed = stage2('S1', false, false, true)
        const text = `${transportDenial(closed)} [legacy_route_failed: ${oneLineReason(routeError)}]`
        denyTrace(closed.code as string, text, { result: 'transport', row: closed.row })
        return { deny: text }
      }
      const noticeKey = e.subagent_type ?? ''
      if (!unroutedNoticed.has(noticeKey)) {
        unroutedNoticed.add(noticeKey)
        if (unroutedNoticed.size > 64) unroutedNoticed.delete(unroutedNoticed.values().next().value as string)
        warned = true
        toast(`${error instanceof Error ? error.message : String(error)}; launching unchanged`)
      }
    }
    // L2 S15: the core decided what to do with a static agent whose definition is not a way to run the authorized provider, model and effort (`agentRedirect`). A redirect already
    // changed the launch to the governed transport of the same provider (the route's model, effort and role travel in its metadata, the task as data); it is launched only while
    // check-agent allows that transport. A refusal names the reason no equivalent transport exists. Neither ever falls back to the agent's own model.
    const enforceLaunch = async (selected: Route | undefined, launched: typeof e): Promise<string | undefined> => {
      if (selected?.agentRedirect && launched.subagent_type) {
        const redirect = selected.agentRedirect
        let why: string | undefined
        if (redirect.state === 'refused') why = oneLineReason(redirect.reason ?? 'no equivalent transport can run the authorized route', 400)
        else if (redirect.state !== 'redirected' || typeof redirect.transport !== 'string' || launched.subagent_type !== redirect.transport) why = 'the core answered a redirect this hook cannot apply exactly'
        else {
          const transport = await agentVerdict($, redirect.transport, cwd)
          if (!transport.allowed) why = `${redirect.transport} is not allowed${transport.reason ? ` (${oneLineReason(transport.reason, 160)})` : ' (the core gave no allow verdict)'}, so ${redirect.from ?? 'the static agent'} has no equivalent transport`
        }
        if (why) {
          const text = `Kairo denied this launch (AGENT_DISPATCH_REDIRECT_REFUSED): the route authorized ${selected.provider}/${selected.targetModel}, but ${why}. Nothing was launched and no model or agent was substituted.`
          trace(() => ({ source: 'hook', role: selected?.role ?? rawRoute?.role, agent: e.subagent_type, taskId, admissionContract: 1, selectedProvider: selected?.provider, selectedModel: selected?.targetModel,
            routingDecision: { kind: 'denied', code: 'AGENT_DISPATCH_REDIRECT_REFUSED', reason: text }, effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
          return text
        }
      }
      // L2 U1 (PEP): the launch that is about to run must be the launch that was authorized.
      if (selected && launched.subagent_type) {
        const refusal = await dispatchRefusal(selected, launched.subagent_type)
        if (refusal) {
          trace(() => ({ source: 'hook', role: selected?.role ?? rawRoute?.role, agent: e.subagent_type, taskId, admissionContract: 1, selectedProvider: selected?.provider, selectedModel: selected?.targetModel,
            routingDecision: { kind: 'denied', code: refusal.code, reason: refusal.text }, effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
          return refusal.text
        }
      }
      // L2 R3-002 (L47): a bridge wrapper runs only a hook-bound hand-over, which exists only under an effective activation. The core is asked about the wrapper the launch is about to
      // dispatch to, as it already is for a direct launch, so an inactive contract is denied here with the core's own actionable reason before anything is handed over or dispatched.
      // A wrapper the hook redirected to is denied on any non-allow (no usable verdict included); a wrapper launched as is under name enforcement was already asked about, and with
      // enforcement off only the hand-over denial applies. Launches that do not use the bridge transport never reach this check.
      const wrapperName = launched.subagent_type
      if (typeof wrapperName === 'string' && TRANSPORT_AGENT_NAME.test(wrapperName) && (wrapperName !== e.subagent_type || options.enforceAgents === false)) {
        const asked = await agentVerdict($, wrapperName, cwd)
        const handoverMissing = asked.code === 'handover_unavailable'
        if (!asked.allowed && (handoverMissing || wrapperName !== e.subagent_type)) {
          const text = asked.reason ?? `Kairo denied this launch (HANDOVER_UNVERIFIED): ${wrapperName} runs only a task hand-over and the core gave no allow verdict for it. Nothing was launched.`
          trace(() => ({ source: 'hook', role: selected?.role ?? rawRoute?.role, agent: e.subagent_type, taskId, admissionContract: 1, selectedProvider: selected?.provider, selectedModel: selected?.targetModel,
            routingDecision: { kind: 'denied', code: handoverMissing ? 'handover_unavailable' : 'HANDOVER_UNVERIFIED', reason: text }, effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
          return text
        }
      }
    }
    // M2 S4 (B1): the core admitted this model-less launch on the seat's model, not on the parent's. The launch about to be dispatched must be exactly that provider and model; a directive or
    // route read that differs, or no route at all (the launch would run unchanged on an unknown parent model), is denied here and nothing is dispatched.
    if (verdict.seatBilled) {
      const billed = verdict.seatBilled
      const same = route !== undefined && route.provider === billed.provider && typeof route.targetModel === 'string' && route.targetModel.toLowerCase() === billed.model.toLowerCase()
      if (!same) {
        const text = `Kairo denied this launch (SEAT_BILLING_MISMATCH): billing approved ${billed.provider}/${billed.model} for ${e.subagent_type ?? 'this agent'}, but the launch would run ${route ? `${route.provider}/${route.targetModel}` : 'unchanged on the inherited model'}. Nothing was launched and no model was substituted.`
        trace(() => ({ source: 'hook', role: route?.role ?? rawRoute?.role, agent: e.subagent_type, taskId, admissionContract: 1, selectedProvider: route?.provider, selectedModel: route?.targetModel,
          routingDecision: { kind: 'denied', code: 'SEAT_BILLING_MISMATCH', reason: text }, effectiveLaunch: { evidence: 'unknown' }, quotaSnapshot: pacing }))
        return { deny: text }
      }
    }
    { const refused = await enforceLaunch(route, input); if (refused !== undefined) return { deny: refused } }
    // L2 U1: a transport wrapper receives its task as data. The exact bytes the wrapper would pipe to `team exec` are written by a process, never re-typed by
    // the wrapper agent (which lost `$`, backslashes and quotes). A launch that cannot hand its task over is denied, not launched with a retyped task.
    const handOver = await handOverTask(input, route !== undefined)
    if (typeof handOver === 'string') {
      trace(() => ({ source: 'hook', agent: e.subagent_type, taskId, routingDecision: { kind: 'denied', code: 'TASK_HANDOVER_FAILED', reason: handOver }, effectiveLaunch: { evidence: 'unknown' } }))
      return { deny: handOver }
    }
    input = handOver
    const decisionDeny = await decisionDenial($, e.prompt, cwd)
    if (decisionDeny) return { deny: decisionDeny }
    // Stage 02 Unit 6: launch authority on the native path. When the verdict said this project's authority is active, the launch takes its
    // grant here (kairo team grant-agent): once the route fixed the agent, provider and model that will run, after every other deny check and
    // immediately before the launch. A provider bridge needs none (its kairo team exec takes its own). The grant is settled exactly once
    // when the launch stops (traceOutcome: the foreground result, or SubagentStop for a background launch). No usable answer denies.
    const grantedIds = new Set<string>()
    const grantLaunch = async (launched: typeof e, selected: Route | undefined, executionId: string): Promise<string | undefined> => {
      const name = launched.subagent_type ?? ''
      const provider = selected?.provider ?? agentProvider(name)
      const model = selected?.targetModel ?? ((typeof launched.model === 'string' && launched.model) || ownModels.get(name) || '')
      let answer: any
      try {
        const ran = await bounded(() => runKairo($, ['team', 'grant-agent', '--agent', name, '--adapter', provider, '--model', model, ...taskArgs, '--execution-id', executionId, ...location, '--json'], { timeoutMs: 2000 }))
        if (ran.timedOut) throw new Error('did not answer within 2 seconds')
        if (ran.exitCode !== 0) throw new Error(`exited with code ${ran.exitCode}`)
        answer = JSON.parse(ran.stdout)
      } catch (error) {
        return `Kairo launch authority is active for this project and kairo team grant-agent ${oneLineReason(error instanceof Error ? error.message : String(error))}, so this launch carries no grant; nothing was launched.`
      }
      if (answer?.allowed === true && answer.authority?.state === 'granted' && answer.authority.executionId === executionId) { grantedIds.add(executionId); return undefined }
      if (answer?.allowed === true && answer.authority?.state === 'not_required') return undefined
      return answer?.allowed === false && typeof answer.reason === 'string' && answer.reason ? answer.reason
        : 'Kairo launch authority is active for this project and kairo team grant-agent gave no valid answer, so this launch carries no grant; nothing was launched.'
    }
    const settleLaunch = async (executionId: string, outcome: string) => {
      grantedIds.delete(executionId)
      const status = outcome === 'exhausted' ? 'exhausted' : outcome === 'completed' || outcome === 'stopped' ? 'completed' : 'failed'
      // A settlement that fails leaves the grant consumed until the core reconciles it; it never changes the launch result.
      try { await bounded(() => runKairo($, ['team', 'settle-agent', '--execution-id', executionId, '--status', status, ...location, '--json'], { timeoutMs: 2000 })) } catch { /* reconciled later */ }
    }
    if (verdict.authorityRequired) {
      const refused = await grantLaunch(input, route, launchTraceId)
      if (refused) {
        trace(() => ({ source: 'hook', agent: e.subagent_type, taskId, routingDecision: { kind: 'denied', code: 'LAUNCH_AUTHORITY_REFUSED', reason: refused }, effectiveLaunch: { evidence: 'unknown' } }))
        return { deny: refused }
      }
    }
    // Only a launch that passed every deny check is a delegation worth a checkpoint.
    checkpoint($, checkpointGate, 'delegate', cwd)
    const launchVisible = async (selected: Route | undefined, launched: typeof e, launchTraceId: string) => {
      const label = selected
        ? `${selected.role ?? e.subagent_type ?? 'Agent'} | ${selected.displayName ?? planRows.find(row => row.role === selected.role && row.provider === selected.provider && row.modelId === selected.targetModel)?.displayName ?? selected.targetModel} (${selected.provider})`
        : e.subagent_type ?? 'Agent'
      await notice($, `▶ ${label} started`)
      if (!selected) {
        let deferred = false
        try {
          const result = await next(launched)
          const pending = backgroundLaunch(result, launched.run_in_background)
          if (pending?.agentId) {
            background.set(pending.agentId, async () => {
              await notice($, `■ ${label} finished`)
              await traceOutcome(launchTraceId, 'stopped')
            })
            deferred = true
          }
          return result
        } finally { if (!deferred) await notice($, `■ ${label} finished`) }
      }
      { const p = launchParts(selected, launched, ownModels)
        // The task card shows who really runs the work; only a known role is worth the prefix.
        if (p.role !== 'Unknown role' && typeof e.description === 'string') launched = { ...launched, description: `${p.role} · ${p.model} (${p.provider}) — ${e.description}` } }
      const token = Symbol()
      running.set(token, launchLabel(selected, launched, ownModels))
      { const p = launchParts(selected, launched, ownModels); spinning.set(token, `${p.role} · ${p.model} (${p.provider})`) }
      await setPane($, () => ({ running: [...running.values()] }))
      const clear = async () => { running.delete(token); spinning.delete(token); await setPane($, () => ({ running: [...running.values()] })) }
      let deferred = false
      try {
        const result = await next(launched)
        const pending = backgroundLaunch(result, launched.run_in_background)
        if (pending?.agentId) {
          background.set(pending.agentId, async transcript => {
            await clear()
            await notice($, `■ ${label} finished`)
            const observed = await observe(selected, launched, transcript, launchTraceId)
            // Known advisory: legacy ledger 'completed' means host stop here,
            // not worker completion; a transport child may still be running.
            await traceOutcome(launchTraceId, 'stopped', () => recordOutcome(selected, launched.subagent_type, launchTraceId, 'completed', undefined, { alias: aliasOf(selected, launched), observed }))
          })
          deferred = true
        }
        return result
      } finally { if (!deferred) { await clear(); await notice($, `■ ${label} finished`) } }
    }
    // Keep launch context stable even when the handover refreshes rawRoute.
    const launchPayloads = new Map<string, Record<string, unknown>>()
    const tracedOutcomes = new Set<string>()
    const claudeLaunchIdentity = (selected: Route | undefined, launched: typeof e): { authorizedModel?: string, dispatchedModel?: string, requestedEffort?: string, effortApplied?: false } => {
      if (!selected || selected.provider !== 'claude' || typeof selected.targetModel !== 'string' || !selected.targetModel || selected.targetModel === 'agent-own') return {}
      const dispatched = typeof launched.model === 'string' && launched.model ? launched.model : launched.subagent_type === CLAUDE_TRANSPORT ? selected.targetModel : undefined
      const effort = requestedNativeEffort(selected, typeof launched.model === 'string' && launched.model ? launched.model : undefined)
      return { authorizedModel: selected.targetModel, ...(dispatched ? { dispatchedModel: dispatched } : {}), ...(effort ? { requestedEffort: effort, effortApplied: false as const } : {}) }
    }
    const launchPayload = (traceId: string, decision: any, selected: Route | undefined, launched: typeof e, error?: string) => {
      const name = launched.subagent_type
      const actual = selected ? launchParts(selected, launched, ownModels) : undefined
      const provider = name?.endsWith('-codex') ? vendor(name) : actual?.provider ?? (name ? vendor(name) : undefined)
      const knownModel = actual?.model === 'Model unconfirmed' ? undefined : actual?.model
      const actualModel = provider === 'claude' ? launched.model ?? (name ? ownModels.get(name) : undefined) : knownModel ?? (name ? ownModels.get(name) : undefined)
      // `override` stays in the persisted row for schema stability; no launch input can set it any more.
      // admissionContract only declares the capability; the core stamps the row from its own read of the project file.
      return { source: 'hook', traceId, taskId, executionId: traceId, role: decision?.role, agent: e.subagent_type, override: false, admissionContract: 1,
        // A launch that ran without a valid route is a Router decision (or silence) the host did not enforce.
        ...(error ? { enforcement: 'not_prevented' } : {}),
        candidates: Array.isArray(decision?.admission?.candidates) ? decision.admission.candidates.filter((c: any) => c != null).map((c: any) => ({ provider: c.provider, model: c.modelId })) : [],
        selectedProvider: decision?.provider, selectedModel: decision?.targetModel,
        rejectionReasons: Array.isArray(decision?.rejections) ? decision.rejections : [], selectionReason: decision?.why, strategyFingerprint: decision?.strategyFingerprint, cell: decision?.cell?.id,
        // A directive of the operational or continuity class is that kind of row (T3.1); it is never recorded as governed or as absent.
        routingDecision: { kind: proto?.kind === 'directive' && (proto.directive.traceClass === 'operational' || proto.directive.traceClass === 'continuity') ? proto.directive.traceClass : error ? (decision ? 'invalid' : 'absent') : 'valid', code: decision?.decision, reason: error },
        // L2 T6b (L17): for a Claude route the selected model (authorized: the route's) and the dispatched one (the alias the Agent tool received, or the model the
        // kairo-claude transport was handed) are recorded apart. The reported model is never here: only an observation row carries it, and none means unknown.
        effectiveLaunch: { agent: name, provider, model: actualModel, evidence: provider && actualModel ? 'requested' : 'unknown', ...claudeLaunchIdentity(selected, launched) },
        quotaSnapshot: pacing, ...directiveBlock(), ...(application ? { application } : {}),
        // T3.4: a launch the known-reviewer snapshot could not cover carries the structured reason (never a denial, never protection).
        ...(proto?.kind === 'unchanged' && proto.coverage ? { coverage: { code: COVERAGE_INCOMPLETE, reason: proto.coverage } } : {}) }
    }
    const traceLaunch = (id: string, decision: any, selected: Route | undefined, launched: typeof e, error?: string, parentExecutionId?: string) => {
      trace(() => {
        const payload = { ...launchPayload(id, decision, selected, launched, error), parentExecutionId }
        launchPayloads.set(id, payload)
        return payload
      })
    }
    // One outcome per started launch. Accounting remains only at its existing sites.
    const traceOutcome = async (id: string, outcome: string, account?: () => Promise<void>) => {
      if (tracedOutcomes.has(id)) return
      tracedOutcomes.add(id)
      trace(() => ({ ...(launchPayloads.get(id) ?? { executionId: id, taskId, agent: e.subagent_type }), source: 'outcome', outcome }))
      if (grantedIds.has(id)) await settleLaunch(id, outcome)
      if (account) await account()
    }
    const foregroundOutcome = (result: unknown) => {
      const info = exitInfo(result)
      if (info.failed) return 'failed'
      const row = result as { result?: { isError?: boolean, is_error?: boolean }, isError?: boolean, is_error?: boolean } | undefined
      if (info.exitCode === 0 || row?.isError === false || row?.is_error === false || row?.result?.isError === false || row?.result?.is_error === false) return 'completed'
      return 'unknown'
    }
    // Only a Claude subagent's own transcript is evidence of its model. A Codex-backed agent or a kairo
    // transport wrapper has a Claude transcript too, but that is the transport, never the worker.
    const observe = async (selected: Route | undefined, launched: typeof e, transcript: string | undefined, launchTraceId: string): Promise<string[] | undefined> => {
      try {
        const name = launched.subagent_type
        if (!selected || selected.provider !== 'claude' || !name || vendor(name) !== 'claude' || name.startsWith('kairo-') || !transcript) return undefined
        const observation = (extra: Record<string, unknown>) => trace(() => ({ ...launchPayload(launchTraceId, rawRoute, selected, launched, routeError), source: 'observation', observedProvider: 'claude', ...extra }))
        // A transcript path that yields no model leaves a visible, bounded unverified row: a fixed reason, never an error or a path.
        let text: unknown
        try { text = await bounded(() => $.fs.read(transcript)) } catch { text = undefined }
        if (typeof text !== 'string') { observation({ identityStatus: 'unverified', identityReason: 'unreadable' }); return undefined }
        const models = distinctByFrequency(transcriptModels(text))
        if (!models.length) { observation({ identityStatus: 'unverified', identityReason: 'no-model' }); return undefined }
        observation({ observedModels: models })
        return models
      } catch { return undefined } // Telemetry never changes a launch or its result.
    }
    traceLaunch(launchTraceId, rawRoute, route, input, routeError)
    // T3.2: the ledger row says which consumers may read it and separates the provider requested, the one the Router selected and the
    // launch attempted (adapter and model). It never names an observed provider: a launch has not run.
    const directed2 = proto?.kind === 'directive' ? proto.directive : undefined
    const ledgerClass = directed2 && !staleAtApply ? ({ linked: 'evidence', operational: 'operational', continuity: 'continuity' } as Record<string, string | undefined>)[directed2.routing.ledger] : undefined
    const classArgs = ledgerClass ? ['--launch-class', ledgerClass, '--requested-provider', agentProvider(e.subagent_type), ...(route ? ['--selected-provider', route.provider] : [])] : []
    if (route) recordLaunch(route, input.subagent_type, launchTraceId, aliasOf(route, input), classArgs)
    // A continuity launch (P7, P13, P15) writes a distribution row too; the unchanged agent is the attempt, the directive's provider is not recorded as the one that ran.
    else if (directed2 && !staleAtApply && directed2.action === 'keep' && directed2.routing.ledger === 'continuity' && input.subagent_type) {
      recordLaunch({ provider: agentProvider(input.subagent_type), targetModel: (typeof input.model === 'string' && input.model) || ownModels.get(input.subagent_type) || 'agent-own' } as Route, input.subagent_type, launchTraceId, undefined, classArgs)
    }
    // Never catch and replay a failed Agent invocation.
    let original: Awaited<ReturnType<typeof launchVisible>>
    try { original = await launchVisible(route, input, launchTraceId) } catch (error) {
      void traceOutcome(launchTraceId, 'failed')
      throw error
    }
    if (!route) {
      if (!backgroundLaunch(original, input.run_in_background)) void traceOutcome(launchTraceId, foregroundOutcome(original))
      return original
    }
    // An asynchronous launch result only confirms the start; the subagent is still working.
    if (backgroundLaunch(original, input.run_in_background)) return original
    const info = exitInfo(original)
    let exhausted: { provider: string, reason: string } | null
    try { exhausted = await detectExhaustion(original, route) } catch {
      if (!warned) { warned = true; toast('exhaustion detection unavailable; keeping original result') }
      void traceOutcome(launchTraceId, foregroundOutcome(original))
      return original
    }
    const providerFailure = !exhausted ? providerErrorReason(original, info.failed) : undefined
    if (!exhausted && !providerFailure) {
      const status = info.failed ? 'failed' : 'completed'
      const alias = aliasOf(route, input)
      const transcript = finishedTranscripts.get(reportedAgentId(original) ?? '')
      // Without a transcript nothing is awaited: the outcome is written at once, as before.
      if (!transcript) void traceOutcome(launchTraceId, foregroundOutcome(original), () => recordOutcome(route!, input.subagent_type, launchTraceId, status, undefined, { alias })).catch(() => {})
      else void observe(route, input, transcript, launchTraceId).then(observed => traceOutcome(launchTraceId, foregroundOutcome(original), () => recordOutcome(route!, input.subagent_type, launchTraceId, status, undefined, { alias, observed }))).catch(() => {})
      return original
    }
    // Quota exhaustion and provider errors share one bounded handover; a task failure never reaches it.
    const stopped = exhausted ?? { provider: route.provider, reason: providerFailure! }
    const verb = exhausted ? 'stopped on quota' : 'failed with a provider error'
    // A replacement never reaches a provider that either route excludes for this task (S100).
    // L13 (R2): a Claude replacement that does not state the containment of its role is unverified, so it is never a replacement either.
    const forbidden = (candidate: Route) => (candidate.provider === 'claude' && candidate.containment === undefined) || [...(route!.excludedProviders ?? []), ...(candidate.excludedProviders ?? []), ...(route!.exhaustedProviders ?? []), ...(candidate.exhaustedProviders ?? [])].includes(candidate.provider)
    // Different provider first, then a different model on the same provider.
    const nextCandidate = async (): Promise<Route> => {
      const deficits = route!.distribution?.deficits ?? {}
      const providers = [...new Set(Object.keys(route!.distribution?.targets ?? {}).sort((a, b) => (deficits[b] ?? 0) - (deficits[a] ?? 0)).map(key => key.split('/')[0]))]
        .filter(provider => provider !== route!.provider)
      for (const provider of providers) {
        try { const found = await readRoute(provider); if (canLaunch(found) && !forbidden(found)) return found } catch { /* try the next provider */ }
      }
      const same = await readRoute()
      if (canLaunch(same) && !forbidden(same) && same.provider === route!.provider && same.targetModel !== route!.targetModel) return same
      if (canLaunch(same) && !forbidden(same) && same.provider !== route!.provider) return same
      throw new Error('no other qualified candidate')
    }

    // The handover attempt has its own id before it asks, because a directive is bound to one attempt.
    const resumedTraceId = newTraceId()
    const retryPrompt = `Previous ${stopped.provider} provider ${verb}. Continue from the current working tree state; do not redo finished work.\n\n${e.prompt ?? ''}`
    // Under a directive a replacement is a NEW decision (attempt kind handover). keep or deny, or a contract that allows no
    // replacement (an independent review), means no replacement launch: a finished attempt is never re-run.
    let directiveRetry: typeof e | undefined
    const directiveReplacement = async (): Promise<Route> => {
      const handover = { priorProvider: route!.provider, priorModel: route!.targetModel, failureCategory: exhausted ? 'capacity' : 'provider_error', attempt: 1, budget: 1 }
      const { classified, now } = await askCore('handover', resumedTraceId, { handover })
      const decided = await resolveNegotiation(classified, now)
      if (decided.kind !== 'directive') throw new Error(decided.kind === 'deny' ? decided.text : 'no valid directive for the handover')
      consume(decided.directive, resumedTraceId, now)
      if (!decided.directive.attempt.replacementAllowed) throw new Error('the admission contract allows no automatic replacement for this launch')
      const applied = applyDirective(decided.directive, e, target => directiveInput(target, resumedTraceId, retryPrompt))
      if (applied.action === 'deny') throw new Error(applied.text)
      if (applied.action === 'keep') throw new Error(`the Router kept the launch (${decided.directive.row}); no replacement`)
      const replacementRoute = routeOf(applied.target)
      if (replacementRoute.provider === route!.provider && replacementRoute.targetModel === route!.targetModel) throw new Error('the Router offered no different launch target')
      directiveRetry = applied.input
      return replacementRoute
    }
    let replacement: Route
    try {
      // This marker must be durable before routing, unlike ordinary accounting.
      await traceOutcome(launchTraceId, exhausted ? 'exhausted' : 'failed', () => recordOutcome(route!, input.subagent_type, launchTraceId, exhausted ? 'exhausted' : 'failed', stopped.reason))
      if (proto?.kind === 'directive') replacement = await directiveReplacement()
      else if (exhausted) {
        replacement = await readRoute()
        if (!canLaunch(replacement) || forbidden(replacement) || replacement.provider === exhausted.provider || replacement.provider === route.provider) {
          throw new Error('no different launchable provider available')
        }
      } else replacement = await nextCandidate()
    } catch (error) {
      toast(`${stopped.provider} ${verb}; handover unavailable (${error instanceof Error ? error.message : String(error)}); keeping original result`)
      return original
    }
    // L2 T6b: a replacement the Agent tool cannot name (and no authorized transport) is no replacement: the original result stands.
    let retry: typeof e
    try { retry = directiveRetry ?? routedInput(replacement, resumedTraceId, retryPrompt, undefined, await claudeTransportFor(replacement)) } catch (error) {
      toast(`${stopped.provider} ${verb}; handover unavailable (${error instanceof Error ? error.message : String(error)}); keeping original result`)
      return original
    }
    // R3-001: the replacement passes the same enforcement as the first launch (redirect, dispatch conformance, bridge wrapper) before its hand-over; a non-conformant one is no replacement.
    { const refused = await enforceLaunch(replacement, retry)
      if (refused !== undefined) { toast(`${stopped.provider} ${verb}; handover unavailable (${oneLineReason(refused)}); keeping original result`); return original } }
    // L2 U1: the replacement wrapper receives its task as data too; a replacement that cannot is no replacement.
    { const handed = await handOverTask(retry, true)
      if (typeof handed === 'string') { toast(`${stopped.provider} ${verb}; handover unavailable (${oneLineReason(handed)}); keeping original result`); return original }
      retry = handed }
    // The replacement is a new launch: under an active launch authority it takes its own grant first.
    if (verdict.authorityRequired) {
      const refused = await grantLaunch(retry, replacement, resumedTraceId)
      if (refused) {
        toast(`${stopped.provider} ${verb}; handover refused by the launch authority (${oneLineReason(refused)}); keeping original result`)
        return original
      }
    }
    traceLaunch(resumedTraceId, { ...rawRoute, ...route, why: 'provider handover' }, replacement, retry, undefined, launchTraceId)
    recordLaunch(replacement, retry.subagent_type, resumedTraceId, aliasOf(replacement, retry))
    let resumed: Awaited<ReturnType<typeof launchVisible>>
    try { resumed = await launchVisible(replacement, retry, resumedTraceId) } catch (error) {
      void traceOutcome(resumedTraceId, 'failed')
      throw error
    }
    if (backgroundLaunch(resumed, retry.run_in_background)) return resumed
    const resumedInfo = exitInfo(resumed)
    let resumedExhaustion: { provider: string, reason: string } | null
    try { resumedExhaustion = await detectExhaustion(resumed, replacement) } catch { void traceOutcome(resumedTraceId, foregroundOutcome(resumed)); return resumed }
    // Exactly one handover: the second result is recorded, never rerouted again.
    void traceOutcome(resumedTraceId, resumedExhaustion ? 'exhausted' : foregroundOutcome(resumed), () => recordOutcome(replacement, retry.subagent_type, resumedTraceId, resumedExhaustion ? 'exhausted' : resumedInfo.failed ? 'failed' : 'completed', resumedExhaustion?.reason ?? (resumedInfo.failed ? providerErrorReason(resumed, true) : undefined))).catch(() => {})
    return resumed
  })
}
