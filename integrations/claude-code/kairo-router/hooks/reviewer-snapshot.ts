// Hook side of kairo.reviewer-snapshot/v1 (S114, S115). The core writes one entry per project under
// <HARNESS_HOME || HOME>/.harness/reviewer-snapshots.json; this module only JUDGES one read of that file and never writes it.
// It is consulted only when there is no valid directive and the core cannot be asked (stage 2 row X7), and it can only restrict:
// the single outcome that changes a launch is a denial of a known Reviewer. It never grants selection, independence, credit or
// acceptance, never renews a validity, and never guesses a project: no realpath, no hashing, no partial directory match.
// Relative imports only (plugin sandbox), so the schema check below mirrors the core's entry shape; a Node test pins both.

export const REVIEWER_SNAPSHOT_V1 = 'kairo.reviewer-snapshot/v1'
/** The longest validity of an entry (S115: 24 hours at most). A longer window is not authority: the entry is ignored. */
export const SNAPSHOT_MAX_VALIDITY_MS = 24 * 3600_000
/** Clock skew tolerated for an entry that claims to be issued slightly in the future. */
export const SNAPSHOT_CLOCK_SKEW_MS = 60_000
/** Trace reason for a launch the snapshot could not cover. It is never a denial and never claims U3 protected the launch. */
export const COVERAGE_INCOMPLETE = 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE'

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** An absolute path with no relative segments, no NUL and no trailing slash (except the root itself): the form the core lists. */
export function normalizedAbsolute(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0')) return false
  if (value !== '/' && value.endsWith('/')) return false
  return !value.split('/').some(part => part === '.' || part === '..') && !value.includes('//')
}

/**
 * Where the core keeps the file, with the SAME precedence as the core's resolveHomeDir (HARNESS_HOME first, else the home
 * directory) and the same fixed suffix. Anything that is not a plain absolute path is unresolvable: the hook never guesses.
 */
export function snapshotPath(harnessHome: unknown, home: unknown): string | undefined {
  const base = harnessHome ?? home
  if (typeof base !== 'string') return undefined
  const trimmed = base.length > 1 ? base.replace(/\/+$/, '') : base
  if (!normalizedAbsolute(trimmed)) return undefined
  return `${trimmed === '/' ? '' : trimmed}/.harness/reviewer-snapshots.json`
}

export type SnapshotJudgement =
  | { kind: 'deny', detail: string }
  // A valid, current, effective entry for exactly this project says the agent is not a known Reviewer: continuity, coverage complete.
  | { kind: 'not_reviewer' }
  // Any doubt: launched unchanged, no credit, recorded as incomplete coverage. Never a successful denial.
  | { kind: 'incomplete', why: string }

const within = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root}/`)
const stringList = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 256)

/** One read of the file, judged once. Every doubt is X7 with an incomplete-coverage reason; only a certain match can deny. */
export function judgeSnapshot(text: unknown, input: { cwd: unknown, agent: string, now: number }): SnapshotJudgement {
  const incomplete = (why: string): SnapshotJudgement => ({ kind: 'incomplete', why })
  if (typeof text !== 'string') return incomplete('unreadable')
  let file: unknown
  try { file = JSON.parse(text) } catch { return incomplete('malformed') }
  if (!isObject(file) || file.schema !== REVIEWER_SNAPSHOT_V1 || !isObject(file.entries)) return incomplete('malformed')
  if (!normalizedAbsolute(input.cwd) || input.cwd === '/') return incomplete('cwd_unresolved')
  const cwd = input.cwd
  // Matching is by exact root or by whole directory segments, never by a prefix of a name (/a/repo is not /a/repo2). An entry whose
  // roots cannot be read cannot be matched; an entry that claims this directory but is otherwise broken still counts as a match, so it
  // makes the case ambiguous or incomplete instead of letting another entry deny on its own.
  const matched = Object.entries(file.entries).filter(([, entry]) => isObject(entry) && Array.isArray(entry.roots) && entry.roots.length > 0 && entry.roots.length <= 64
    && entry.roots.every(root => normalizedAbsolute(root) && root !== '/') && entry.roots.some(root => within(cwd, root as string)))
  if (matched.length === 0) return incomplete('no_match')
  if (matched.length > 1) return incomplete('ambiguous_roots')
  const [key, raw] = matched[0] as [string, Record<string, unknown>]
  const issued = typeof raw.issuedAt === 'string' ? Date.parse(raw.issuedAt) : NaN
  const expires = typeof raw.expiresAt === 'string' ? Date.parse(raw.expiresAt) : NaN
  const shapeOk = raw.schema === REVIEWER_SNAPSHOT_V1 && typeof raw.projectKey === 'string' && raw.projectKey === key && typeof raw.admissionEffective === 'boolean'
    && stringList(raw.reviewers, 256) && (raw.approvalRef === null || isObject(raw.approvalRef))
    && Number.isFinite(issued) && Number.isFinite(expires) && expires > issued && expires - issued <= SNAPSHOT_MAX_VALIDITY_MS
  if (!shapeOk) return incomplete('invalid_entry')
  if (issued > input.now + SNAPSHOT_CLOCK_SKEW_MS) return incomplete('issued_in_the_future')
  // The validity belongs to the moment the core generated the evidence. An expired entry is no authority to deny and no permission.
  if (input.now >= expires) return incomplete('expired')
  if (raw.admissionEffective !== true) return incomplete('admission_not_effective')
  return (raw.reviewers as string[]).includes(input.agent)
    ? { kind: 'deny', detail: 'the core is unreachable; the last approved team lists this agent as a Reviewer and its admission contract was effective; this launch was not evaluated' }
    : { kind: 'not_reviewer' }
}
