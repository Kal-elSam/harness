// The known-reviewer snapshot (S114, S115) through the real core and the real hook. Every case asserts the EFFECTIVE host launch:
// whether anything reached the host launch, what was denied, and what the trace recorded. The snapshot is written by the real core
// (a negotiated route answer of bin/kairo.js, or the core writer itself), the hook is the unmodified register.ts, the core is made
// unreachable by timing out the route and status processes, and the host launch is a recorder. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { matrixWorld, addWorktree, WORKTREE } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, routeArgvs, ran, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './live/support.js';

guardActiveCheckouts();

const mod = await import(new URL('../../src/global/team/reviewer-snapshot.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'reviewer-snapshot.ts')).href);
const { resolveHomeDir } = await import(new URL('../../src/global/paths.js', import.meta.url).href);

const DISABLED_CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: false };
const COVERAGE = 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE';
// 'down' never runs the real core, so the snapshot is exactly what it was before the launch.
const DOWN = [{ sub: 'route', mode: 'down' }, { sub: 'status', mode: 'down' }];
const known = agentEvent('team-reviewer-codex', { prompt: reviewPrompt() });
const gentle = agentEvent('review-risk', { prompt: reviewPrompt() });
const builder = agentEvent('team-builder', { prompt: reviewPrompt() });
const unknownRole = agentEvent('team-explorer', { prompt: reviewPrompt() });
const HOUR = 3600_000;

const file = w => mod.reviewerSnapshotPath(w.dirs.harness);
/** The real core writes the snapshot, exactly as a negotiated route answer does for the first launch of a project. */
const seed = w => {
  const answer = w.directive('team-reviewer-codex', { agent: 'team-reviewer-codex', originalProvider: 'claude', sessionId: 'seed', attemptId: 'attempt-seed-1', attemptKind: 'initial' });
  assert.equal(answer.status, 0, answer.stderr);
  return file(w);
};
const edit = async (w, change) => {
  const doc = JSON.parse(await readFile(file(w), 'utf8'));
  change(doc, doc.entries[w.projectKey]);
  await writeFile(file(w), JSON.stringify(doc));
};
const traceReasons = out => out.traces.map(t => t.routingDecision?.reason ?? '');
// T3.4: the reason is a structured field of the trace row, not a prefix of its free text.
const incompleteWhy = out => out.traces.map(t => t.coverage?.code === COVERAGE ? t.coverage.reason : undefined).find(Boolean);
const noLegacyRoute = out => assert.equal(routeArgvs(out).length, negotiated(out).length, 'no legacy route read happened');

/**
 * A native Claude subagent launch in X7 (L1): the snapshot never authorizes it, so it is denied (fails closed) instead of launched unchanged. Nothing
 * reached the host, no ledger rows, and the denial trace row still carries WHY the snapshot could not cover the launch as a structured field.
 */
function assertX7(out, event, why, message = '') {
  assertDenied(out, 0, 'CONTAINMENT_UNVERIFIED', 'X7', message);
  assert.equal(out.launches.length, 0, `${message} the host launch never happened`);
  assertNoAccounting(out, message);
  noLegacyRoute(out);
  if (why) assert.equal(incompleteWhy(out), why, `${message} incomplete coverage recorded with its cause`);
  else assert.equal(incompleteWhy(out), undefined, `${message} complete coverage: nothing recorded as incomplete`);
  assert.ok(!traceReasons(out).some(r => r.includes(COVERAGE)), `${message} the snapshot is never named as what protected or denied the launch`);
}

test('first launch, core unreachable, known Reviewer with a current effective snapshot: denied, nothing launched', async () => {
  const w = await matrixWorld('snaphook-deny');
  seed(w);
  const out = drive(w, { events: [known], faults: DOWN });
  assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'XS');
  assert.match(out.outcomes[0].denied, /not evaluated/);
  assert.equal(out.launches.length, 0, 'the host launch never happened');
  assertNoAccounting(out);
  noLegacyRoute(out);
  assert.ok(out.traces.some(t => t.routingDecision?.kind === 'denied' && t.routingDecision?.code === 'ADMISSION_STATE_UNKNOWN'), 'a denied trace was recorded');
});

test('with the core unreachable and no snapshot at all the same launch is the X7 denial with incomplete coverage recorded: a missing snapshot authorizes nothing', async () => {
  const w = await matrixWorld('snaphook-absent');
  const out = drive(w, { events: [known], faults: DOWN });
  assertX7(out, known, 'unreadable');
});

test('review-* with a task marker keeps the existing deny (X3), snapshot or not', async () => {
  for (const withSnapshot of [true, false]) {
    const w = await matrixWorld(`snaphook-gentle-${withSnapshot}`);
    if (withSnapshot) seed(w);
    const out = drive(w, { events: [gentle], faults: DOWN });
    assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'X3', `snapshot ${withSnapshot}:`);
    assert.equal(out.launches.length, 0);
  }
});

test('a native Builder is denied in X7 with no accounting, whatever the snapshot says; coverage is complete when the snapshot says it is no Reviewer', async () => {
  const w = await matrixWorld('snaphook-builder');
  seed(w);
  assertX7(drive(w, { events: [builder], faults: DOWN }), builder, null, 'Builder with a current snapshot:');
  const w2 = await matrixWorld('snaphook-builder-nosnap');
  assertX7(drive(w2, { events: [builder], faults: DOWN }), builder, 'unreadable', 'Builder without a snapshot:');
});

test('unknown role: the X7 denial comes from the missing proof of containment, never from the snapshot', async () => {
  const w = await matrixWorld('snaphook-unknown-role');
  seed(w);
  assertX7(drive(w, { events: [unknownRole], faults: DOWN }), unknownRole, null);
});

test('without a task marker a known Reviewer is not admission-bound: the snapshot is not consulted (nothing recorded as incomplete); as a native subagent it is still denied in X7', async () => {
  const w = await matrixWorld('snaphook-nomarker');
  seed(w);
  const event = agentEvent('team-reviewer-codex');
  const out = drive(w, { events: [event], faults: DOWN });
  assertX7(out, event, null);
});

test('a snapshot of another project never denies as XS: X7 denial with incomplete coverage', async () => {
  const w = await matrixWorld('snaphook-other');
  seed(w);
  await edit(w, (doc, entry) => { delete doc.entries[w.projectKey]; doc.entries.f00dfeedf00dfeed = { ...entry, projectKey: 'f00dfeedf00dfeed', roots: ['/somewhere/else/repo'] }; });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'no_match');
});

test('a path-prefix sibling never matches: /a/repo is not /a/repo2, in either direction', async () => {
  const w = await matrixWorld('snaphook-sibling');
  seed(w);
  await edit(w, (doc, entry) => { entry.roots = [w.dirs.project.slice(0, -1)]; });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'no_match', 'root is a name prefix of the launch cwd:');
  await edit(w, (doc, entry) => { entry.roots = [`${w.dirs.project}2`]; });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'no_match', 'launch cwd is a name prefix of the root:');
  await edit(w, (doc, entry) => { entry.roots = [`${w.dirs.project}/`]; });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'no_match', 'a root that is not normalized cannot match:');
});

test('a subdirectory of a root matches at a directory boundary and is denied', async () => {
  const w = await matrixWorld('snaphook-subdir');
  seed(w);
  await mkdir(join(w.dirs.project, 'packages', 'app'), { recursive: true });
  const out = drive(w, { events: [known], faults: DOWN, project: join(w.dirs.project, 'packages', 'app') });
  assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'XS');
});

test('expired: still an XS denial inside the 24 hours, the X7 denial after (incomplete coverage); the hook never renews the validity', async () => {
  const w = await matrixWorld('snaphook-expiry');
  seed(w);
  assertDenied(drive(w, { events: [known], faults: DOWN }), 0, 'ADMISSION_STATE_UNKNOWN', 'XS', 'fresh:');
  const near = drive(w, { events: [{ op: 'clock', offsetMs: 23 * HOUR }, known], faults: DOWN });
  assert.match(near.outcomes[1].denied ?? '', /XS/, 'inside the window it still denies');
  const late = drive(w, { events: [{ op: 'clock', offsetMs: 24 * HOUR + 60_000 }, known], faults: DOWN });
  // Past the window the snapshot is only incomplete coverage: it denies nothing as XS and authorizes nothing, so the native subagent is the X7 denial.
  assert.match(late.outcomes[1].denied ?? '', /\(CONTAINMENT_UNVERIFIED, X7\)/);
  assert.equal(late.outcomes[1].launchedOnHost, 0);
  assert.equal(incompleteWhy(late), 'expired');
  const entry = JSON.parse(await readFile(file(w), 'utf8')).entries[w.projectKey];
  assert.equal(Date.parse(entry.expiresAt) - Date.parse(entry.issuedAt), 24 * HOUR, 'the file was never touched by the hook');
});

test('entries the hook cannot trust never deny: window over 24 hours, issued in the future, other key, wrong schema', async () => {
  const cases = {
    'window over 24 hours': (doc, e) => { e.expiresAt = new Date(Date.parse(e.issuedAt) + 48 * HOUR).toISOString(); },
    'issued in the future': (doc, e) => { e.issuedAt = new Date(Date.now() + 3 * HOUR).toISOString(); e.expiresAt = new Date(Date.now() + 5 * HOUR).toISOString(); },
    'entry key differs from its projectKey': (doc, e) => { e.projectKey = 'abababababababab'; },
    'entry schema': (doc, e) => { e.schema = 'kairo.reviewer-snapshot/v2'; },
    'reviewers is not a list': (doc, e) => { e.reviewers = 'team-reviewer-codex'; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = await matrixWorld('snaphook-untrusted');
    seed(w);
    await edit(w, change);
    const out = drive(w, { events: [known], faults: DOWN });
    assertX7(out, known, name === 'issued in the future' ? 'issued_in_the_future' : 'invalid_entry', `${name}:`);
  }
});

test('corrupt, unreadable, wrong-schema and non-object files never deny: X7 (denied, incomplete coverage recorded)', async () => {
  const bodies = { 'not JSON': '{broken', 'wrong file schema': JSON.stringify({ schema: 'kairo.reviewer-snapshot/v9', entries: {} }), 'entries is a list': JSON.stringify({ schema: 'kairo.reviewer-snapshot/v1', entries: [] }), 'a list': '[]', empty: '' };
  for (const [name, body] of Object.entries(bodies)) {
    const w = await matrixWorld('snaphook-corrupt');
    seed(w);
    await writeFile(file(w), body);
    assertX7(drive(w, { events: [known], faults: DOWN }), known, 'malformed', `${name}:`);
  }
  const w = await matrixWorld('snaphook-eisdir');
  await rm(file(w), { force: true });
  await mkdir(file(w), { recursive: true });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'unreadable', 'a directory where the file belongs:');
});

test('ambiguous roots never deny: the same root in two entries, and nested roots matching two entries', async () => {
  for (const [name, roots] of [['same root', w => [w.dirs.project]], ['nested root', w => [dirname(w.dirs.project)]]]) {
    const w = await matrixWorld('snaphook-ambiguous');
    seed(w);
    await edit(w, (doc, entry) => { doc.entries.cafecafecafecafe = { ...entry, projectKey: 'cafecafecafecafe', roots: roots(w) }; });
    assertX7(drive(w, { events: [known], faults: DOWN }), known, 'ambiguous_roots', `${name}:`);
  }
});

test('a broken entry that claims this directory makes the case incomplete instead of letting another entry deny alone', async () => {
  const w = await matrixWorld('snaphook-broken-claim');
  seed(w);
  await edit(w, (doc, entry) => { doc.entries.badbadbadbadbad0 = { roots: [w.dirs.project], junk: true }; });
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'ambiguous_roots');
});

test('admissionEffective false (disabled, or enabled without an activation record): X7 denial with incomplete coverage', async () => {
  const w = await matrixWorld('snaphook-notfx');
  seed(w);
  await w.setContract(DISABLED_CONTRACT);
  assert.equal((await mod.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, { trigger: 'disable' })).action, 'written');
  assert.equal(JSON.parse(await readFile(file(w), 'utf8')).entries[w.projectKey].admissionEffective, false);
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'admission_not_effective');
});

test('explicit valid disablement keeps legacy (S107 C1) for a gentle-ai actor over a snapshot that still says effective; a native Claude subagent is denied by X7 (L7 F2)', async () => {
  const w = await matrixWorld('snaphook-legacy');
  seed(w);
  await w.setContract(DISABLED_CONTRACT); // not refreshed: the stale snapshot still says effective
  const out = drive(w, { events: [gentle], faults: [{ sub: 'route', mode: 'down' }] });
  assertLaunchedUnchanged(out, 0, gentle);
  assert.ok(ran(out, 'admission').length >= 1, 'stage 1 read the contract state from the core');
  assert.equal(incompleteWhy(out), undefined, 'the snapshot was not consulted: the core answered the status query');
  // A native Claude subagent (even a known Reviewer) has no legacy route on a failed channel: the closed X7 decides it, never the snapshot and never a launch.
  const native = drive(w, { events: [known], faults: [{ sub: 'route', mode: 'down' }] });
  assertDenied(native, 0, 'CONTAINMENT_UNVERIFIED', 'X7');
  assert.equal(native.launches.length, 0);
  assert.equal(incompleteWhy(native), undefined, 'the snapshot was not consulted: the core answered the status query');
});

test('the snapshot is not consulted while the core answers: a reachable core decides, nothing is denied by the snapshot', async () => {
  const w = await matrixWorld('snaphook-reachable');
  seed(w);
  const out = drive(w, { events: [known] });
  assert.doesNotMatch(out.outcomes[0].denied ?? '', /XS/);
  assert.equal(negotiated(out).length, 1);
});

test('unknown worktree: the X7 denial records REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE, no credit; once the core lists it, it is covered (XS)', async () => {
  const w = await matrixWorld('snaphook-worktree');
  seed(w);
  const linked = addWorktree(w.dirs.project, join(w.dirs.root, 'linked-wt'), 'feature-y');
  const out = drive(w, { events: [known], faults: DOWN, project: linked });
  assertX7(out, known, 'no_match');
  // The next successful core answer (from any worktree of the project) lists the new root.
  const refreshed = await mod.refreshReviewerSnapshot(w.dirs.harness, linked, { trigger: 'route' });
  assert.equal(refreshed.action, 'written');
  assertDenied(drive(w, { events: [known], faults: DOWN, project: linked }), 0, 'ADMISSION_STATE_UNKNOWN', 'XS');
});

test('HARNESS_HOME precedence: the hook reads where the core writes, and never the other location', async () => {
  const w = await matrixWorld('snaphook-home');
  seed(w);
  const real = file(w);
  const text = await readFile(real, 'utf8');
  // The decoy sits under HOME while HARNESS_HOME is set: the core would never write it there, so the hook must not read it.
  const decoy = join(w.dirs.home, '.harness', 'reviewer-snapshots.json');
  await mkdir(dirname(decoy), { recursive: true });
  await writeFile(decoy, text);
  await rm(real);
  assertX7(drive(w, { events: [known], faults: DOWN }), known, 'unreadable', 'HARNESS_HOME set, file only under HOME:');
  // Without HARNESS_HOME the core falls back to HOME, and so does the hook.
  const env = { PATH: process.env.PATH, HOME: w.dirs.home, TMPDIR: w.dirs.tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  assertDenied(drive(w, { events: [known], faults: DOWN, hookEnv: { HOME: w.dirs.home }, coreEnv: env }), 0, 'ADMISSION_STATE_UNKNOWN', 'XS', 'HARNESS_HOME unset:');
  // An unresolvable base is a doubt, never a guess.
  assertX7(drive(w, { events: [known], faults: DOWN, hookEnv: { HARNESS_HOME: '', HOME: w.dirs.home } }), known, 'unreadable', 'empty HARNESS_HOME:');
  assertX7(drive(w, { events: [known], faults: DOWN, hookEnv: { HOME: 'relative/home' } }), known, 'unreadable', 'relative HOME:');
});

test('the hook resolves the location exactly like the core for every environment that has a plain absolute base', () => {
  // The core is resolveHomeDir(env) = env.HARNESS_HOME ?? homedir(); the hook sees the same two variables through env.get.
  for (const env of [{ HARNESS_HOME: '/h' }, { HARNESS_HOME: '/h/' }, { HARNESS_HOME: '/' }, { HARNESS_HOME: '/h/sub/dir' }]) {
    const coreSide = mod.reviewerSnapshotPath(resolveHomeDir({ ...env }));
    assert.equal(hook.snapshotPath(env.HARNESS_HOME, '/ignored/home'), coreSide.replace(/\/{2,}/g, '/'), JSON.stringify(env));
  }
  // No HARNESS_HOME: the core falls back to the process home directory, which is the HOME the hook reads.
  assert.equal(hook.snapshotPath(undefined, homedir()), mod.reviewerSnapshotPath(resolveHomeDir({})));
  assert.equal(hook.snapshotPath(null, '/u'), '/u/.harness/reviewer-snapshots.json');
  // Anything that is not a plain absolute base is a doubt for the hook: it never guesses a location.
  for (const [harness, home] of [['', '/u'], ['rel', '/u'], ['/h/../x', '/u'], ['/h/./x', '/u'], ['/h//x', '/u'], [undefined, undefined], [undefined, ''], [undefined, 'relative']]) {
    assert.equal(hook.snapshotPath(harness, home), undefined, `unresolvable: ${JSON.stringify([harness, home])}`);
  }
});
