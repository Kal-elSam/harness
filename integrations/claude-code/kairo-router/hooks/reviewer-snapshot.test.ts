import { expect, test } from 'claude-code/testing'
import { COVERAGE_INCOMPLETE, REVIEWER_SNAPSHOT_V1, judgeSnapshot, normalizedAbsolute, snapshotPath } from './reviewer-snapshot'

const NOW = Date.parse('2026-11-09T12:00:00.000Z')
const iso = (offset: number) => new Date(NOW + offset).toISOString()
const HOUR = 3600_000
const entry = (extra: Record<string, unknown> = {}) => ({ schema: REVIEWER_SNAPSHOT_V1, projectKey: 'aaaa', roots: ['/work/repo', '/work/repo-wt'], approvalRef: { approvedAt: '2026-11-01T00:00:00Z' },
  reviewers: ['team-reviewer-codex'], admissionEffective: true, issuedAt: iso(-HOUR), expiresAt: iso(23 * HOUR), ...extra })
const file = (entries: Record<string, unknown>) => JSON.stringify({ schema: REVIEWER_SNAPSHOT_V1, entries })
const judge = (text: unknown, cwd: unknown = '/work/repo', agent = 'team-reviewer-codex', now = NOW) => judgeSnapshot(text, { cwd, agent, now })

test('a current effective entry for exactly this project denies a known Reviewer and nobody else', () => {
  expect(judge(file({ aaaa: entry() })).kind).toBe('deny')
  expect(judge(file({ aaaa: entry() }), '/work/repo/packages/app').kind).toBe('deny')
  expect(judge(file({ aaaa: entry() }), '/work/repo-wt').kind).toBe('deny')
  expect(judge(file({ aaaa: entry() }), '/work/repo', 'team-builder')).toEqual({ kind: 'not_reviewer' })
})

test('directory boundaries only: a name prefix never matches', () => {
  expect(judge(file({ aaaa: entry() }), '/work/repo2')).toEqual({ kind: 'incomplete', why: 'no_match' })
  expect(judge(file({ aaaa: entry({ roots: ['/work/repo2'] }) }), '/work/repo')).toEqual({ kind: 'incomplete', why: 'no_match' })
  expect(judge(file({ aaaa: entry({ roots: ['/work/repo/'] }) }), '/work/repo')).toEqual({ kind: 'incomplete', why: 'no_match' })
  expect(judge(file({ aaaa: entry({ roots: ['/'] }) }), '/work/repo')).toEqual({ kind: 'incomplete', why: 'no_match' })
})

test('cwd that is not a plain absolute path is unresolvable', () => {
  for (const cwd of [null, '', 'relative', '/work/../repo', '/work//repo', '/work/repo/', '/']) expect(judge(file({ aaaa: entry() }), cwd)).toEqual({ kind: 'incomplete', why: 'cwd_unresolved' })
})

test('every doubt is incomplete coverage, never a denial', () => {
  const cases: Array<[string, unknown, string]> = [
    ['undefined text', undefined, 'unreadable'], ['not JSON', '{x', 'malformed'], ['wrong file schema', JSON.stringify({ schema: 'x', entries: {} }), 'malformed'],
    ['entries is a list', JSON.stringify({ schema: REVIEWER_SNAPSHOT_V1, entries: [] }), 'malformed'], ['array root', '[]', 'malformed'],
    ['no entry for the project', file({ bbbb: entry({ projectKey: 'bbbb', roots: ['/else'] }) }), 'no_match'],
    ['expired', file({ aaaa: entry({ expiresAt: iso(-1) }) }), 'expired'], ['expires exactly now', file({ aaaa: entry({ expiresAt: iso(0) }) }), 'expired'],
    ['window over 24 hours', file({ aaaa: entry({ issuedAt: iso(0), expiresAt: iso(24 * HOUR + 1) }) }), 'invalid_entry'],
    ['window inverted', file({ aaaa: entry({ issuedAt: iso(0), expiresAt: iso(-5) }) }), 'invalid_entry'],
    ['issued in the future', file({ aaaa: entry({ issuedAt: iso(2 * HOUR), expiresAt: iso(5 * HOUR) }) }), 'issued_in_the_future'],
    ['admissionEffective false', file({ aaaa: entry({ admissionEffective: false }) }), 'admission_not_effective'],
    ['admissionEffective is a string', file({ aaaa: entry({ admissionEffective: 'true' }) }), 'invalid_entry'],
    ['key differs from projectKey', file({ aaaa: entry({ projectKey: 'zzzz' }) }), 'invalid_entry'], ['entry schema', file({ aaaa: entry({ schema: 'v2' }) }), 'invalid_entry'],
    ['reviewers not a list', file({ aaaa: entry({ reviewers: 'team-reviewer-codex' }) }), 'invalid_entry'],
    ['two entries match', file({ aaaa: entry(), bbbb: entry({ projectKey: 'bbbb', roots: ['/work'] }) }), 'ambiguous_roots'],
    ['broken entry claims the directory', file({ aaaa: entry(), bbbb: { roots: ['/work/repo'] } }), 'ambiguous_roots'],
  ]
  for (const [name, text, why] of cases) expect([name, judge(text)]).toEqual([name, { kind: 'incomplete', why }])
})

test('the validity belongs to the core: 24 hours is the longest window and an entry exactly at it is accepted', () => {
  expect(judge(file({ aaaa: entry({ issuedAt: iso(0), expiresAt: iso(24 * HOUR) }) })).kind).toBe('deny')
})

test('the location uses the core precedence and rejects anything that is not a plain absolute base', () => {
  expect(snapshotPath('/h', '/u')).toBe('/h/.harness/reviewer-snapshots.json')
  expect(snapshotPath(undefined, '/u')).toBe('/u/.harness/reviewer-snapshots.json')
  expect(snapshotPath(null, '/u/')).toBe('/u/.harness/reviewer-snapshots.json')
  for (const [harness, home] of [['', '/u'], ['rel', '/u'], ['/h/../x', '/u'], [undefined, undefined], [undefined, 'rel'], [42, '/u']]) expect(snapshotPath(harness, home)).toBeUndefined()
  expect(normalizedAbsolute('/a/b')).toBe(true)
  expect(normalizedAbsolute('/a/b/')).toBe(false)
  expect(COVERAGE_INCOMPLETE).toBe('REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE')
})
