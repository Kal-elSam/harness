// Official Team Readiness, deliverable 4, first half: T14 (G4, versioned approval of the official team, D-OD1) and T15 (G5, global or
// per-project team selection, R6).
//
// Owner text: "4. La aprobación debe identificar política, proveedores, modelos, roles, esfuerzos, alternativas y restricciones
// autorizadas. Vincular la confirmación a la huella presentada en la vista previa." "5. Aprobar o seleccionar un equipo no concede
// autorización de ejecución. La fase debe permanecer separada del Execution Gate." "aprobar y seleccionar el equipo no debe habilitar su
// ejecución mientras el Execution Gate siga incompleto." "La aprobación debe vincularse a la huella exacta que se presentó al usuario. Si
// el alcance cambia entre la vista previa y la confirmación, debe solicitarse nuevamente la aprobación."
// Offline: scratch HOME fixtures only; no provider CLI, no network, no inference. Never auto-approves a real team.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NOW, aa, scratch, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';
import { fixture, tree } from './team-route-fixture.test.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';
import { approvalFingerprintOf } from '../src/global/team/official-team-approval.js';
import { scoredModels } from './helpers/synthetic-evidence.js';

const PUBLISHED = { entries: [{ id: 'claude-opus-8-2', displayName: 'Claude Opus 8.2', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', contextWindow: 1000000 }], lifecycle: [] };
const world = (changes = {}) => ({
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED, ...changes
});
const withoutSonnet = () => world({ claude: world().claude.filter((row) => row !== 'claude-sonnet-8-3'), aaModels: world().aaModels.filter((row) => row.slug !== 'claude-sonnet-8-3') });
const withoutGptC3 = () => world({ codex: world().codex.filter((row) => row !== 'gpt-c3'), aaModels: world().aaModels.filter((row) => row.slug !== 'gpt-c3') });
const withNewOpus = () => world({ claude: [...world().claude, 'claude-opus-9-0'], aaModels: [...world().aaModels, aa('claude-opus-9-0', 95)] });
const claudeOnly = () => world({ codex: [], aaModels: world().aaModels.filter((row) => !row.slug.startsWith('gpt')) });

/** One `kairo team ...` call through the public CLI entry on the seeded account world of `home`; returns the printed JSON and exit code. */
async function team(home, currentWorld, options, extraDeps = {}) {
  const lines = [];
  const previous = process.exitCode;
  process.exitCode = undefined;
  const result = await runTeamCli({ json: true, cwd: home, ...options }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, currentWorld.claude ?? []), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(currentWorld) }, ...extraDeps
  });
  const exitCode = process.exitCode ?? 0;
  process.exitCode = previous;
  const text = lines.join('\n');
  return { result, exitCode, text, out: options.json === false ? null : JSON.parse(text) };
}

async function seeded(t, currentWorld = world()) {
  const home = await scratch(t, 'kairo-approval-');
  await seedWorld(home, currentWorld);
  return home;
}
const exists = async (path) => { try { await stat(path); return true; } catch { return false; } };
const approvalPath = (home) => harnessHomePaths(home).officialTeamApprovalPath;
const preview = (home, w = world()) => team(home, w, { teamAction: 'default', defaultAction: 'approve' });
const confirm = (home, fingerprint, w = world()) => team(home, w, { teamAction: 'default', defaultAction: 'approve', yes: true, ...(fingerprint ? { fingerprint } : {}) });
const readDefault = async (home, w = world()) => (await team(home, w, { teamAction: 'default' })).out;

// ---------- T14 (G4): versioned approval bound to the previewed fingerprint ----------

test('T14: approve without --yes previews the seven approved dimensions and the Approval Fingerprint, and writes nothing', async (t) => {
  const home = await seeded(t);
  const before = await tree(home);
  const { out, exitCode } = await preview(home);
  assert.equal(exitCode, 0);
  assert.equal(out.applied, false);
  assert.match(out.approvalFingerprint, /^sha256:[0-9a-f]{64}$/);
  // The seven S14 dimensions plus `declared` (L13): the declared limits (efforts, context window) behind the authorized efforts.
  assert.deepEqual(Object.keys(out.scope).sort(), ['alternatives', 'constraints', 'declared', 'efforts', 'models', 'policy', 'providers', 'roles']);
  assert.deepEqual(out.scope.declared['claude::claude-opus-8-2'], { efforts: ['low', 'medium', 'high', 'max'], contextWindow: 1000000 });
  assert.deepEqual(out.scope.declared['claude::claude-haiku-8-1'], { efforts: [], contextWindow: null }, 'undeclared limits stay empty, never the fallback');
  assert.match(out.scope.policy.version, /^kairo\.official-composition-policy\/v\d+$/);
  assert.deepEqual(out.scope.providers, ['claude', 'codex']);
  assert.ok(out.scope.models.includes('claude::claude-haiku-8-1') && out.scope.models.includes('codex::gpt-c1'), JSON.stringify(out.scope.models));
  assert.equal(out.scope.roles.length, 9, 'every official role, seated or not');
  for (const row of out.scope.roles) assert.ok(row.responsibilities && typeof row.responsibilities === 'object', JSON.stringify(row));
  const builder = out.scope.alternatives.Builder;
  assert.ok(builder.includes('claude::claude-haiku-8-1') && builder.includes('claude::claude-sonnet-8-3'), JSON.stringify(builder));
  assert.deepEqual(out.scope.efforts.Explorer['claude::claude-opus-8-2'], ['low', 'medium', 'high', 'max'], 'the model list of the published pages');
  assert.deepEqual(out.scope.efforts.Builder['claude::claude-haiku-8-1'], ['low', 'medium', 'high'], 'the provider fallback list');
  assert.equal(out.scope.constraints.limits.modelRoleCap, 2);
  assert.equal(out.scope.constraints.permissions.launch, false);
  assert.equal(out.scope.constraints.permissions.write, false);
  assert.equal(out.scope.constraints.permissions.delivery, false);
  assert.ok(out.scope.constraints.independence && out.scope.constraints.billing, JSON.stringify(out.scope.constraints));
  assert.match(out.compositionFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.match(out.next, new RegExp(`kairo team default approve --yes --fingerprint ${out.approvalFingerprint}`));
  assert.equal(await exists(approvalPath(home)), false);
  assert.deepEqual(await tree(home), before, 'the preview writes nothing');
  const text = (await team(home, world(), { teamAction: 'default', defaultAction: 'approve', json: false })).text;
  for (const word of ['policy', 'providers', 'models', 'roles', 'efforts', 'declared limits', 'alternatives', 'constraints']) assert.match(text, new RegExp(`^${word}:`, 'm'), text);
  assert.match(text, /^ {2}claude::claude-opus-8-2: efforts low, medium, high, max; context window 1000000$/m, text);
  assert.match(text, new RegExp(out.approvalFingerprint));
  assert.match(text, /Preview only/);
});

test('T14: --yes needs the previewed fingerprint; with it, one versioned record is written; no strategy, no Git, no permission', async (t) => {
  const home = await seeded(t);
  const shown = (await preview(home)).out;
  const missing = await confirm(home, null);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.out.code, 'fingerprint_required');
  assert.equal(await exists(approvalPath(home)), false, 'nothing written without the fingerprint');
  const before = await tree(home);
  const { out, exitCode } = await confirm(home, shown.approvalFingerprint);
  assert.equal(exitCode, 0, JSON.stringify(out));
  assert.equal(out.applied, true);
  const text = await readFile(approvalPath(home), 'utf8');
  const record = JSON.parse(text);
  // The record is the only write: no project strategy, routing cache or any other state.
  await rm(approvalPath(home));
  assert.deepEqual(await tree(home), before, 'nothing but the approval record is written');
  await writeFile(approvalPath(home), text);
  assert.equal(record.schema, 'kairo.official-team-approval/v1');
  assert.equal(record.version, 1);
  assert.equal(record.approvalFingerprint, shown.approvalFingerprint);
  assert.equal(record.compositionFingerprint, shown.compositionFingerprint);
  assert.deepEqual(record.scope, shown.scope);
  assert.deepEqual(record.grants, { launch: false, write: false, delivery: false, projectStrategy: false });
  // A second approval of the same scope is a new version of the one record.
  const again = await confirm(home, shown.approvalFingerprint);
  assert.equal(again.exitCode, 0);
  assert.equal(JSON.parse(await readFile(approvalPath(home), 'utf8')).version, 2);
});

test('T14: a fingerprint that is not the current scope is refused and nothing is written (scope changed since the preview)', async (t) => {
  const home = await seeded(t);
  const shown = (await preview(home)).out;
  const wrong = await confirm(home, `sha256:${'0'.repeat(64)}`);
  assert.equal(wrong.exitCode, 1);
  assert.equal(wrong.out.code, 'approval_fingerprint_mismatch');
  assert.equal(await exists(approvalPath(home)), false);
  // The scope changes between the preview and the confirmation: the previewed fingerprint no longer binds.
  await seedWorld(home, withNewOpus());
  const changed = await confirm(home, shown.approvalFingerprint, withNewOpus());
  assert.equal(changed.exitCode, 1);
  assert.equal(changed.out.code, 'approval_fingerprint_mismatch');
  assert.match(changed.out.error, /kairo team default approve/);
  assert.equal(await exists(approvalPath(home)), false, 'a changed scope needs a new preview and approval');
});

test('T14: team default reports the approval state: none, then valid with the Composition Fingerprint', async (t) => {
  const home = await seeded(t);
  const before = await readDefault(home);
  assert.equal(before.approval.state, 'none');
  assert.match(before.approval.compositionFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(before.authorization.granted, false);
  const shown = (await preview(home)).out;
  await confirm(home, shown.approvalFingerprint);
  const after = await readDefault(home);
  assert.equal(after.approval.state, 'valid');
  assert.equal(after.approval.version, 1);
  assert.equal(after.approval.approvalFingerprint, shown.approvalFingerprint);
  assert.equal(after.approval.compositionFingerprint, shown.compositionFingerprint);
  assert.equal(after.approval.compositionChanged, false);
  assert.deepEqual(after.approval.staleEvents, []);
  assert.equal(after.authorization.granted, false, 'approval grants no operational permission');
  assert.equal(after.authorization.governedLaunchPermitted, false);
  const text = (await team(home, world(), { teamAction: 'default', json: false, details: true })).text;
  assert.match(text, /^approval: valid \(version 1/m, text);
});

test('T14 (D-OD1 a): quota, effort within limits, a pre-authorized alternative and a benchmark update keep the approval valid', async (t) => {
  const home = await seeded(t);
  const shown = (await preview(home)).out;
  await confirm(home, shown.approvalFingerprint);
  // Temporary quota change: tight Claude quota lowers the Builder effort within its authorized list.
  // D1 re-pin (2026-12-07): the Builder quota exception is gone, so a tight quota on Claude alone moves the Builder to the more
  // efficient Codex seat. Both providers are tight here: the Builder seat stays and only its effort moves within the declared limits.
  await appendUsageSamples(home, 'claude', { status: 'measured', windows: [
    { label: 'Current session', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString() },
    { label: 'Current week (all models)', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString() }] }, { now: () => NOW - 60_000 });
  await appendUsageSamples(home, 'codex', { status: 'measured', windows: [
    { label: 'Current session', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString() },
    { label: 'Current week (all models)', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString() }] }, { now: () => NOW - 60_000 });
  const tight = await readDefault(home);
  const builder = tight.seats.find((seat) => seat.role === 'Builder');
  assert.equal(builder.configurationKey, 'claude::claude-haiku-8-1::low', 'the effort moved within the authorized limits');
  assert.equal(tight.approval.state, 'valid', JSON.stringify(tight.approval));
  assert.equal(tight.approval.compositionChanged, true);
  assert.notEqual(tight.approval.compositionFingerprint, shown.compositionFingerprint);

  // Substitution by a pre-authorized alternative (claude-sonnet-8-3 gone: the Deliverer moves to its authorized alternative gpt-c3).
  // D1 re-pin (2026-12-07): the efficient default team already seats the Deliverer on claude-sonnet-8-3 (old: gpt-c3), so the removed
  // model is now claude-sonnet-8-3 and the alternative gpt-c3 (old: gpt-c3 removed, alternative claude-sonnet-8-3).
  const other = await seeded(t);
  const approved = (await preview(other)).out;
  await confirm(other, approved.approvalFingerprint);
  await seedWorld(other, withoutSonnet());
  const moved = await readDefault(other, withoutSonnet());
  assert.equal(moved.seats.find((seat) => seat.role === 'Deliverer').physicalKey, 'codex::gpt-c3');
  assert.ok(approved.scope.alternatives.Deliverer.includes('codex::gpt-c3'));
  assert.equal(moved.approval.state, 'valid', JSON.stringify(moved.approval));
  assert.equal(moved.approval.compositionChanged, true);

  // A benchmark update alone (gpt-c3 scores 57 instead of 56; same seats).
  const third = await seeded(t);
  await confirm(third, (await preview(third)).out.approvalFingerprint);
  const bench = world({ aaModels: world().aaModels.map((row) => (row.slug === 'gpt-c3' ? aa('gpt-c3', 57) : row)) });
  await seedWorld(third, bench);
  const benchmarked = await readDefault(third, bench);
  assert.equal(benchmarked.approval.state, 'valid');
});

test('T14 (D-OD1 b): a model outside the authorized set or a new provider makes the approval stale', async (t) => {
  const home = await seeded(t);
  await confirm(home, (await preview(home)).out.approvalFingerprint);
  await seedWorld(home, withNewOpus());
  const outside = await readDefault(home, withNewOpus());
  assert.equal(outside.approval.state, 'stale');
  assert.ok(outside.approval.staleEvents.some((event) => event.event === 'model_outside_authorized_set' && event.role === 'Builder'
    && event.physicalKey === 'claude::claude-opus-9-0'), JSON.stringify(outside.approval.staleEvents));
  assert.equal(outside.authorization.granted, false);
  const text = (await team(home, withNewOpus(), { teamAction: 'default', json: false, details: true })).text;
  assert.match(text, /^approval: stale \(model_outside_authorized_set/m, text);

  const solo = await seeded(t, claudeOnly());
  await confirm(solo, (await preview(solo, claudeOnly())).out.approvalFingerprint, claudeOnly());
  assert.deepEqual(JSON.parse(await readFile(approvalPath(solo), 'utf8')).scope.providers, ['claude']);
  await seedWorld(solo, world());
  const added = await readDefault(solo);
  assert.equal(added.approval.state, 'stale');
  assert.ok(added.approval.staleEvents.some((event) => event.event === 'new_provider' && event.provider === 'codex'), JSON.stringify(added.approval.staleEvents));
});

test('T14 (D-OD1 b): a changed role responsibility, safety constraint or composition policy makes the approval stale; a corrupt record is invalid', async (t) => {
  const home = await seeded(t);
  await confirm(home, (await preview(home)).out.approvalFingerprint);
  const original = JSON.parse(await readFile(approvalPath(home), 'utf8'));
  // An approval recorded under other responsibilities, constraints or policy (as an older release would have): its own fingerprint is consistent.
  const rewrite = async (mutate) => {
    const record = structuredClone(original);
    // An older release wrote no policy (stage 03A S26 derives it from the scope on read); a policy that disagrees with its scope is invalid.
    delete record.policy;
    mutate(record.scope);
    record.approvalFingerprint = approvalFingerprintOf(record.scope);
    await writeFile(approvalPath(home), JSON.stringify(record));
    return (await readDefault(home)).approval;
  };
  const responsibility = await rewrite((scope) => { scope.roles.find((row) => row.role === 'Reviewer').responsibilities.permission = 'scoped-write'; });
  assert.equal(responsibility.state, 'stale');
  assert.ok(responsibility.staleEvents.some((event) => event.event === 'role_responsibility_changed' && event.role === 'Reviewer'), JSON.stringify(responsibility));
  const constraint = await rewrite((scope) => { scope.constraints.limits.modelRoleCap = 3; });
  assert.equal(constraint.state, 'stale');
  assert.ok(constraint.staleEvents.some((event) => event.event === 'safety_constraint_changed'), JSON.stringify(constraint));
  const policy = await rewrite((scope) => { scope.policy.version = 'kairo.official-composition-policy/v0'; });
  assert.equal(policy.state, 'stale');
  assert.ok(policy.staleEvents.some((event) => event.event === 'composition_policy_changed'), JSON.stringify(policy));
  // A record whose stored fingerprint does not match its stored scope is never trusted.
  const corrupt = structuredClone(original);
  corrupt.scope.providers = ['claude'];
  await writeFile(approvalPath(home), JSON.stringify(corrupt));
  assert.equal((await readDefault(home)).approval.state, 'invalid');
});

// ---------- T15 (G5): global or per-project selection; selecting is not approving and never authorizes execution ----------

const kairo = (f, ...args) => spawnSync(process.execPath, [resolve('bin/kairo.js'), ...args], { env: { ...envOf(f) }, encoding: 'utf8' });
function envOf(f) {
  const env = { ...process.env, HARNESS_HOME: f.home, HOME: f.home };
  for (const key of ['KAIRO_HOST', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'OPENCODE_CLIENT']) delete env[key];
  return env;
}
const strategyBytes = async (f) => readFile(join(f.home, '.harness', 'sessions', (await import('../src/global/next/project-key.js')).projectKeyForPath(f.cwd), 'project-strategy.json'));

test('T15: use default --global selects the official team; the route blocks with no fallback to the project team; selecting is not approving', async (t) => {
  const f = await fixture(t);
  // The cached models carry benchmark evidence the scorer qualifies: the project team's seat routes before the selection (03B: an approved seat is not a qualified model).
  await f.cache({ models: scoredModels(f.inputs.models), roles: { Builder: { pool: scoredModels(f.inputs.roles.Builder.pool) } } });
  const routedBefore = f.cli('--role', 'Builder');
  assert.equal(JSON.parse(routedBefore.stdout).decision, 'ROUTED');
  const strategyBefore = await strategyBytes(f);
  const used = kairo(f, 'team', 'use', 'default', '--global', '--json', '--cwd', f.home);
  assert.equal(used.status, 0, used.stderr + used.stdout);
  const selection = JSON.parse(used.stdout);
  assert.equal(selection.team, 'default');
  assert.equal(selection.scope, 'global');
  assert.equal(selection.approval.state, 'none');
  assert.equal(selection.execution.authorized, false);
  assert.equal(await exists(harnessHomePaths(f.home).officialTeamApprovalPath), false, 'selecting is not approving');
  const blocked = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(blocked.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(blocked.reasonCode, 'official_team_not_approved');
  assert.equal(blocked.provider, null);
  assert.equal(blocked.model, null);
  assert.equal(blocked.teamSelection.team, 'default');
  assert.equal(blocked.teamSelection.scope, 'global');
  assert.notEqual(blocked.provider, f.model.adapterId, 'never the project team');
  assert.deepEqual(await strategyBytes(f), strategyBefore, 'the project strategy is never rewritten');
  const shown = kairo(f, 'team', 'show', '--json', '--cwd', f.cwd);
  assert.equal(shown.status, 0, shown.stderr + shown.stdout);
  const show = JSON.parse(shown.stdout);
  assert.equal(show.teamSelection.team, 'default');
  assert.equal(show.teamSelection.scope, 'global');
  assert.equal(show.officialTeam.approval.state, 'none');
  assert.equal(show.officialTeam.execution.authorized, false);
  const text = kairo(f, 'team', 'show', '--cwd', f.cwd).stdout;
  assert.match(text, /^Team in effect: official default team \(selected globally\)/m, text);
  const routes = JSON.parse(kairo(f, 'team', 'routes', '--json', '--cwd', f.cwd).stdout);
  assert.ok(routes.rows.length > 0 && routes.rows.every((row) => row.decision === 'OFFICIAL_TEAM_BLOCKED' && row.provider === null), JSON.stringify(routes.rows));
});

test('T15: use project restores the specialized team byte-identical with no analysis; use default per project overrides it again', async (t) => {
  const f = await fixture(t);
  await f.cache();
  const routedBefore = f.cli('--role', 'Builder').stdout;
  const strategyBefore = await strategyBytes(f);
  assert.equal(kairo(f, 'team', 'use', 'default', '--global', '--json', '--cwd', f.cwd).status, 0);
  const sessionsBefore = await tree(join(f.home, '.harness', 'sessions'));
  const back = kairo(f, 'team', 'use', 'project', '--json', '--cwd', f.cwd);
  assert.equal(back.status, 0, back.stderr + back.stdout);
  const restored = JSON.parse(back.stdout);
  assert.equal(restored.team, 'project');
  assert.equal(restored.scope, 'project');
  assert.equal(restored.analysisRun, false);
  assert.equal(f.cli('--role', 'Builder').stdout, routedBefore, 'the specialized team routes byte-identical');
  assert.deepEqual(await strategyBytes(f), strategyBefore);
  assert.deepEqual(await tree(join(f.home, '.harness', 'sessions')), sessionsBefore, 'no analysis, proposal or strategy write');
  // The per-project choice wins over the global one, in both directions.
  assert.equal(kairo(f, 'team', 'use', 'default', '--json', '--cwd', f.cwd).status, 0);
  const projectBlocked = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(projectBlocked.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(projectBlocked.teamSelection.scope, 'project');
});

test('T15: an approved and valid official team still never launches: the route names the seat and stays non-launchable', async (t) => {
  const home = await seeded(t);
  await confirm(home, (await preview(home)).out.approvalFingerprint);
  await team(home, world(), { teamAction: 'use', useTarget: 'default', global: true });
  const project = join(home, 'project');
  await mkdir(project);
  const officialTeam = { getService: async () => serviceFor(home, world().claude), evidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(world()) }, userHome: home, env: {} };
  const route = await readTeamRoute({ role: 'Builder', cwd: project, homeDir: home }, { resolveRoot: async () => project, now: () => NOW, officialTeam });
  assert.equal(route.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(route.reasonCode, 'official_team_execution_not_authorized');
  assert.equal(route.provider, null);
  assert.equal(route.model, null);
  assert.equal(route.officialTeam.approval.state, 'valid');
  assert.equal(route.officialTeam.seat.physicalKey, 'claude::claude-haiku-8-1');
  assert.equal(route.officialTeam.launchable, false);
  // Stale: blocked with the stale reason, never the other team.
  await seedWorld(home, withNewOpus());
  const staleTeam = { ...officialTeam, getService: async () => serviceFor(home, withNewOpus().claude), evidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(withNewOpus()) } };
  const stale = await readTeamRoute({ role: 'Builder', cwd: project, homeDir: home }, { resolveRoot: async () => project, now: () => NOW, officialTeam: staleTeam });
  assert.equal(stale.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(stale.reasonCode, 'official_team_approval_stale');
  assert.equal(stale.provider, null);
});

test('T15: the negotiated launch directive never qualifies the project team while the official team is selected; a linked review is denied', async () => {
  const { matrixWorld, BUILDER_TEAM, REVIEWER_TEAM } = await import('./core-hook/helpers.js');
  const { writeTeamSelection } = await import('../src/global/team/team-selection.js');
  const w = await matrixWorld('official-selected', { team: BUILDER_TEAM });
  const facts = { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-aaaa' };
  const before = w.directive('team-builder', facts).json;
  assert.equal(before.qualification.state, 'ok', JSON.stringify(before));
  assert.ok(before.qualification.qualified.length > 0);
  await writeTeamSelection({ homeDir: w.dirs.harness, scope: 'global', team: 'default' });
  const after = w.directive('team-builder', facts).json;
  assert.equal(after.qualification.state, 'scorer_failed', JSON.stringify(after));
  assert.deepEqual(after.qualification.qualified, [], 'the project team is never a candidate');
  assert.notEqual(after.action, 'redirect');
  assert.equal(after.credit.selection, 'none');
  // A linked independent review (governed) is denied outright.
  const r = await matrixWorld('official-selected-review', { team: REVIEWER_TEAM });
  await r.writer('codex', 'sol');
  const baseline = r.directive('team-reviewer-codex', { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-baseline', task: { id: 'task-1' } }).json;
  assert.equal(baseline.row, 'P12', JSON.stringify(baseline));
  assert.notEqual(baseline.action, 'deny');
  await writeTeamSelection({ homeDir: r.dirs.harness, scope: 'global', team: 'default' });
  const review = r.directive('team-reviewer-codex', { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-bbbb', task: { id: 'task-1' } }).json;
  assert.equal(review.action, 'deny', JSON.stringify(review));
  assert.equal(review.row, 'P9');
});

test('T15: a linked non-review task launch is denied while the official team is selected (P17, never the P15 continuity keep)', async () => {
  const { matrixWorld, BUILDER_TEAM } = await import('./core-hook/helpers.js');
  const { writeTeamSelection } = await import('../src/global/team/team-selection.js');
  const w = await matrixWorld('official-selected-linked', { team: BUILDER_TEAM });
  const baseline = w.directive('team-builder', { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-base', task: { id: 'task-1' } }).json;
  assert.notEqual(baseline.action, 'deny', JSON.stringify(baseline));
  assert.equal(baseline.qualification.state, 'ok');
  await writeTeamSelection({ homeDir: w.dirs.harness, scope: 'global', team: 'default' });
  const linked = w.directive('team-builder', { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-cccc', task: { id: 'task-1' } }).json;
  assert.equal(linked.action, 'deny', JSON.stringify(linked));
  assert.equal(linked.row, 'P17');
  assert.equal(linked.reasonCode, 'NO_AUTHORIZED_ROUTE');
  // An unlinked launch keeps the existing continuity semantics (no credit, never a redirect to the project team).
  const unlinked = w.directive('team-builder', { originalProvider: 'codex', sessionId: 'sess-1', attemptId: 'attempt-dddd' }).json;
  assert.equal(unlinked.row, 'P15', JSON.stringify(unlinked));
});

// The service's own (legacy, non-negotiated) route used by governed delegation: it never resolves the project team while the official team is selected.
const serviceModel = (adapterId, modelId, utility = 1) => ({ adapterId, modelId, accessMode: 'automatic', utility, priceInputPerMTok: 1, priceOutputPerMTok: 1, intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8 });
function projectService(home, project, extra = {}) {
  const gptA = serviceModel('codex', 'gpt-a', 2), haiku = serviceModel('claude', 'claude-haiku-1-1', 1);
  const strategy = { status: 'active', profileFingerprint: 'fp', roleCapabilities: { Builder: { required: ['reasoning'] } },
    projectTeam: [{ role: 'Builder', model: gptA, assignmentSource: 'quality' }] };
  return import('../src/global/team/service.js').then(({ createConversationService }) => {
    const service = createConversationService({ homeDir: home, resolveRoot: async () => project, now: () => NOW,
      readProjectStrategy: async () => strategy, listRunRecords: async () => [], ...extra });
    service.snapshot = async () => ({ modelIntelligence: { eligibility: { codex: { ok: true }, claude: { ok: true } }, scoredAll: [gptA, haiku],
      modelEntitlement: { claude: { 'claude-haiku-1-1': { status: 'allowed', reason: null } } },
      providerCapacity: { codex: { quotaRemainingPercent: 50 }, claude: { quotaRemainingPercent: 50 } } } });
    return service;
  });
}

test('T15: the service route of governed delegation answers OFFICIAL_TEAM_BLOCKED while the official team is selected, never the project team', async (t) => {
  const home = await seeded(t);
  const project = join(home, 'project');
  await mkdir(project);
  const officialTeam = { getService: async () => serviceFor(home, world().claude), evidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(world()) }, userHome: home, env: {} };
  const service = await projectService(home, project, { officialTeam });
  const before = await service.routeProjectExecution('Builder', project);
  assert.equal(before.decision, 'ROUTED', JSON.stringify(before));
  // Stage 02 S2 (one quota view for the service route and team route): the live snapshot gives codex a percent but no windows, so the
  // seeded trusted codex observation (5h 43%, weekly 88%) replaces it, while the seeded Claude rows carry no registered source and leave
  // the snapshot's 50% as it was. Per-task distribution then shares by remaining quota and picks claude-haiku-1-1 (deficit 0.538 against
  // 0.462). Before S2 the service route ignored the trusted observation, both providers read 50% and the approved gpt-a stayed.
  assert.equal(before.model.modelId, 'claude-haiku-1-1');
  assert.equal(before.assignmentSource, 'distribution');
  // Stage 02 Unit 2: no task-cost history, so the trusted observation admits by availability (no constant percentage is charged).
  assert.match(before.why, /codex\/gpt-a: Admitted by availability: no task-cost history \(unknown amount\); 5h 43% and weekly 88% are available/);
  await team(home, world(), { teamAction: 'use', useTarget: 'default', global: true });
  const unapproved = await service.routeProjectExecution('Builder', project);
  assert.equal(unapproved.decision, 'OFFICIAL_TEAM_BLOCKED', JSON.stringify(unapproved));
  assert.equal(unapproved.reasonCode, 'official_team_not_approved');
  assert.equal(unapproved.provider, null);
  assert.equal(unapproved.model, null);
  assert.equal(unapproved.teamSelection.scope, 'global');
  await confirm(home, (await preview(home)).out.approvalFingerprint);
  const approved = await service.routeProjectExecution('Builder', project);
  assert.equal(approved.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(approved.reasonCode, 'official_team_execution_not_authorized');
  assert.equal(approved.provider, null);
  assert.equal(approved.officialTeam.launchable, false);
  assert.equal(approved.officialTeam.seat.physicalKey, 'claude::claude-haiku-8-1');
  // Returning to the project team routes it again, unchanged.
  await team(home, world(), { teamAction: 'use', useTarget: 'project', global: true });
  assert.deepEqual(await service.routeProjectExecution('Builder', project), before);
});

test('S2 previous behavior: the service route keeps a live snapshot that has windows; an older trusted observation never replaces it', async (t) => {
  const home = await seeded(t);
  const project = join(home, 'project');
  await mkdir(project);
  const service = await projectService(home, project);
  const windows = (percent) => ({ quotaRemainingPercent: percent, quotaWindows: [
    { kind: '5h', remainingPercent: percent, resetsAtIso: new Date(NOW + 2 * 3_600_000).toISOString() },
    { kind: 'weekly', remainingPercent: percent, resetsAtIso: new Date(NOW + 3 * 86_400_000).toISOString() }] });
  const snapshot = await service.snapshot();
  service.snapshot = async () => ({ modelIntelligence: { ...snapshot.modelIntelligence, providerCapacity: { codex: windows(50), claude: windows(50) } } });
  const route = await service.routeProjectExecution('Builder', project);
  assert.equal(route.decision, 'ROUTED', JSON.stringify(route));
  // The seeded trusted codex observation (43%) is older than the live snapshot (read now) and the snapshot has windows: it stands at 50%.
  assert.match(route.why, /codex\/gpt-a: Admitted by availability: no task-cost history \(unknown amount\); 5h 50% and weekly 50% are available/);
  assert.doesNotMatch(route.why, /43%/);
});

test('T15: an unreadable selection fails closed; an unknown target is a usage error', async (t) => {
  const f = await fixture(t);
  await f.cache();
  await mkdir(harnessHomePaths(f.home).teamSelectionDir, { recursive: true });
  await writeFile(join(harnessHomePaths(f.home).teamSelectionDir, 'global.json'), '{not json');
  const route = JSON.parse(f.cli('--role', 'Builder').stdout);
  assert.equal(route.decision, 'OFFICIAL_TEAM_BLOCKED');
  assert.equal(route.reasonCode, 'team_selection_unreadable');
  assert.equal(route.provider, null);
  const bad = kairo(f, 'team', 'use', 'other', '--cwd', f.cwd);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /kairo team use default|kairo team use project/);
});

test('help names team default approve and team use', () => {
  const result = spawnSync(process.execPath, ['bin/kairo.js', 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /team default \[--json\] \[--cwd PATH\] \[--host /);
  assert.match(result.stdout, /team default approve \[--yes --fingerprint FP\]/);
  assert.match(result.stdout, /team use default \[--global\]/);
  assert.match(result.stdout, /team use project/);
});
