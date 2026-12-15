import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { harnessHomePaths } from '../src/global/paths.js';
import { dirname } from 'node:path';
import { tree } from './team-route-fixture.test.js';
import { writeProjectStrategy, readProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { asks, runTeamOnboardingCli } from '../src/global/team/onboarding.js';

const seat = (role, launchable) => ({ role, provider: 'codex', modelId: 'model-a', routable: false, authorized: false, launch: { launchable } });
const presetOf = ({ recommended = [], provisional = [], ...rest } = {}) => ({
  schema: 'kairo.default-team-preset/v1', action: 'default', ok: true, scope: 'account', recommended, provisional, unavailable: [], errors: [],
  authorization: { granted: false, source: 'none', governedLaunchPermitted: false, reason: 'no permission' }, ...rest
});

async function world(t, { git = true } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'team-onboarding-default-')));
  t.diagnostic(`scratch: ${home} (removed after test)`);
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  if (git) execFileSync('git', ['init', '-q', cwd]);
  return { home, cwd };
}

async function run(home, cwd, { preset, git = true } = {}) {
  const lines = [];
  const reads = [];
  const exitBefore = process.exitCode;
  const result = await runTeamOnboardingCli({ cwd, json: true }, {
    homeDir: home, log: (line) => lines.push(line),
    resolveRoot: async () => { if (!git) throw new Error('Architect requires a Git repository: scratch'); return cwd; },
    readDefaultPreset: async (args) => {
      reads.push(args);
      if (typeof preset === 'function') return preset();
      return preset;
    }
  });
  assert.equal(process.exitCode, exitBefore, 'onboarding never changes the exit code');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), result, 'JSON output is the returned result');
  return { result, reads };
}

const FORBIDDEN = [/session default model/i, /ask the user/i, /one question/i, /Before any other work/i, /kairo team analy(ze|sts)/i, /run /i, /`|<|>|\bCHOICE\b/,
  /default team is (valid|approved|active)/i, /\brecommended\b/i, /authorized\b/i, /falls? back/i];
const assertDefaultTeamAsk = (ask, { git }) => {
  assert.equal(typeof ask, 'string');
  assert.ok(!ask.includes('\n'), 'ask is one paragraph');
  for (const text of ['An official Kairo default team is available.', 'not yet approved for governed delegation', 'You can continue working inline.',
    'Governed delegation requires the applicable team admission and execution permissions.', 'Project-specific team analysis is optional',
    'If the user declines analysis, continue without asking again during this session.']) assert.ok(ask.includes(text), `ask includes ${text}`);
  for (const pattern of FORBIDDEN) assert.ok(!pattern.test(ask), `ask must not match ${pattern}`);
  if (git) assert.ok(!/git init/i.test(ask) && !/Git repository/.test(ask), 'the Git ask does not mention git init');
  else for (const text of ['needs a Git repository', 'git init', 'Do not initialize Git without consent.']) assert.ok(ask.includes(text), `ask includes ${text}`);
};

test('no strategy plus a readable preset reports default_team, writes nothing and persists no strategy', async t => {
  const { home, cwd } = await world(t);
  const before = await tree(home);
  const { result, reads } = await run(home, cwd, { preset: presetOf({ recommended: [seat('Builder', true), seat('Reviewer', false)] }) });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'default_team');
  assertDefaultTeamAsk(result.ask, { git: true });
  assert.deepEqual(result.defaultTeam, { ok: true, recommendedSeats: 2, provisionalSeats: 0, launchableSeats: 1, provisionalOnly: false, authorized: false, git: true });
  assert.equal(reads.length, 1, 'the preset is read once');
  assert.deepEqual(await tree(home), before, 'nothing written under the home');
  assert.equal(await readProjectStrategy(home, cwd), null, 'the preset is never stored as a project strategy');
  assert.ok(!(await readdir(home)).includes('.harness'), 'no harness directory is created');
});

for (const status of ['active', 'suggested', 'stale']) {
  test(`a ${status} strategy wins over the default team and the preset is not read`, async t => {
    const { home, cwd } = await world(t);
    await writeProjectStrategy(home, cwd, { status, projectTeam: [] });
    const { result, reads } = await run(home, cwd, { preset: presetOf({ recommended: [seat('Builder', true)] }) });
    assert.equal(result.state, status);
    assert.deepEqual(Object.keys(result), ['ok', 'state', 'ask'], 'the shape of an existing state is unchanged');
    assert.equal(result.ask, status === 'active' ? null : asks[status]);
    assert.equal(reads.length, 0, 'a project with a strategy never reads the default team');
  });
}

test('no Git plus a readable preset reports default_team and says project analysis needs git init', async t => {
  const { home, cwd } = await world(t, { git: false });
  const before = await tree(home);
  const { result } = await run(home, cwd, { git: false, preset: presetOf({ recommended: [seat('Builder', true)] }) });
  assert.equal(result.state, 'default_team');
  assert.equal(result.defaultTeam.git, false);
  assertDefaultTeamAsk(result.ask, { git: false });
  assert.deepEqual(await tree(home), before);
});

test('no Git plus an unreadable preset keeps not_git and its exact text', async t => {
  const { home, cwd } = await world(t, { git: false });
  const { result } = await run(home, cwd, { git: false, preset: () => { throw new Error('preset unavailable'); } });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'not_git');
  assert.equal(result.ask, asks.not_git);
  assert.equal(result.defaultTeam.ok, false);
  assert.equal(result.defaultTeam.error, 'preset unavailable');
});

const unavailableRole = (role) => ({ role, reason: 'no_candidate', detail: 'no accessible candidate clears this role', causes: [] });
for (const [name, preset] of [
  ['an empty preset (no recommended, no provisional, no unavailable)', presetOf()],
  ['a preset whose seats are all unavailable', presetOf({ unavailable: [unavailableRole('Builder'), unavailableRole('Reviewer')] })],
]) {
  for (const git of [true, false]) {
    test(`${name} keeps ${git ? 'no_team' : 'not_git'} and its exact text${git ? '' : ' without Git'}`, async t => {
      const { home, cwd } = await world(t, { git });
      const before = await tree(home);
      const { result, reads } = await run(home, cwd, { git, preset });
      const state = git ? 'no_team' : 'not_git';
      assert.equal(reads.length, 1);
      assert.equal(result.ok, true);
      assert.equal(result.state, state);
      assert.equal(result.ask, asks[state]);
      assert.deepEqual(result.defaultTeam, { ok: true, recommendedSeats: 0, provisionalSeats: 0, launchableSeats: 0, provisionalOnly: false, authorized: false, git }, 'the zero seats stay visible');
      assert.deepEqual(await tree(home), before);
      assert.equal(await readProjectStrategy(home, cwd), null);
    });
  }
}

test('a mixed preset (recommended, provisional and unavailable seats) reports default_team', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ recommended: [seat('Builder', true)], provisional: [seat('Tester', false)], unavailable: [unavailableRole('Reviewer')] }) });
  assert.equal(result.state, 'default_team');
  assert.deepEqual(result.defaultTeam, { ok: true, recommendedSeats: 1, provisionalSeats: 1, launchableSeats: 1, provisionalOnly: false, authorized: false, git: true });
  assertDefaultTeamAsk(result.ask, { git: true });
});

test('a preset with one provisional seat and no recommended seat is enough for default_team', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ provisional: [seat('Builder', false)] }) });
  assert.equal(result.state, 'default_team');
  assert.equal(result.defaultTeam.provisionalOnly, true);
});

test('the default team asks never tell the agent to ask first, run analysis, call the session default model or use markup', async () => {
  for (const [key, git] of [['default_team', true], ['default_team_no_git', false]]) assertDefaultTeamAsk(asks[key], { git });
  const shared = (ask) => ask.slice(0, ask.indexOf('Project-specific team analysis is optional'));
  assert.equal(shared(asks.default_team_no_git), shared(asks.default_team), 'the no Git ask extends the same message');
});

test('a provisional-only preset reports default_team without claiming recommended seats or authorization', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ provisional: [seat('Builder', true), seat('Tester', true)] }) });
  assert.equal(result.state, 'default_team');
  assert.deepEqual(result.defaultTeam, { ok: true, recommendedSeats: 0, provisionalSeats: 2, launchableSeats: 2, provisionalOnly: true, authorized: false, git: true });
  assertDefaultTeamAsk(result.ask, { git: true });
});

test('seats whose launch agent is not launchable never become launchable or authorized', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ recommended: [seat('Builder', false)], provisional: [seat('Tester', false)] }) });
  assert.equal(result.state, 'default_team');
  assert.equal(result.defaultTeam.launchableSeats, 0);
  assert.equal(result.defaultTeam.authorized, false);
});

test('a preset that claims authorization is rejected as unreadable', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ authorization: { granted: true, source: 'x', governedLaunchPermitted: true } }) });
  assert.equal(result.state, 'no_team');
  assert.equal(result.ask, asks.no_team);
  assert.equal(result.defaultTeam.ok, false);
});

for (const [name, preset] of [
  ['throws', () => { throw new Error('read exploded'); }],
  ['is a failed result', { ok: false, action: 'default', error: 'default failed' }],
  ['reports evidence errors', presetOf({ ok: false, errors: [{ provider: 'codex', code: 'x', message: 'bad evidence' }] })],
  ['is not an object', 'nope'],
  ['has no seat lists', { ok: true, authorization: { granted: false } }],
]) {
  test(`a preset read that ${name} keeps no_team, its exact text and never throws`, async t => {
    const { home, cwd } = await world(t);
    const before = await tree(home);
    const { result } = await run(home, cwd, { preset });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'no_team');
    assert.equal(result.ask, asks.no_team);
    assert.equal(result.defaultTeam.ok, false);
    assert.equal(typeof result.defaultTeam.error, 'string');
    assert.ok(!('recommendedSeats' in result.defaultTeam), 'no simulated team');
    assert.deepEqual(await tree(home), before);
    assert.equal(await readProjectStrategy(home, cwd), null);
  });
}

test('existing state texts keep their exact text and JSON shape', async t => {
  const { home, cwd } = await world(t);
  assert.deepEqual(Object.keys(asks), ['not_git', 'no_team', 'suggested', 'stale', 'default_team', 'default_team_no_git']);
  const { result } = await run(home, cwd, { preset: () => { throw new Error('x'); } });
  assert.deepEqual(Object.keys(result), ['ok', 'state', 'ask', 'defaultTeam']);
  await writeProjectStrategy(home, cwd, { status: 'active', projectTeam: [] });
  assert.deepEqual((await run(home, cwd, { preset: presetOf() })).result, { ok: true, state: 'active', ask: null });
});

test('the default read reuses the team default path: local preflight only, no refresh, and the exit code is restored on failure', async t => {
  const { home, cwd } = await world(t);
  const preflightCalls = [];
  const service = { preflight: async (args) => { preflightCalls.push(args); return { observedAt: '2026-11-24T00:00:00.000Z', providers: [], errors: [] }; } };
  const lines = [];
  const base = { homeDir: home, userHome: home, env: {}, log: (line) => lines.push(line), resolveRoot: async () => cwd, getService: async () => service };
  const before = await tree(home);
  const result = await runTeamOnboardingCli({ cwd, json: true }, base);
  assert.equal(result.state, 'no_team', 'an evidence-less account has no seat to show');
  assert.deepEqual(result.defaultTeam, { ok: true, recommendedSeats: 0, provisionalSeats: 0, launchableSeats: 0, provisionalOnly: false, authorized: false, git: true });
  assert.deepEqual(preflightCalls, [{}], 'one local-mode preflight, no refresh');
  assert.equal(lines.length, 1, 'only the onboarding line is printed, never the preset');
  assert.deepEqual(await tree(home), before);
  const exitBefore = process.exitCode;
  const failed = await runTeamOnboardingCli({ cwd, json: true }, { ...base, log: () => {}, getService: async () => { throw new Error('service down'); } });
  assert.equal(failed.state, 'no_team');
  assert.equal(failed.defaultTeam.ok, false);
  assert.equal(process.exitCode, exitBefore, 'the preset failure does not leak its exit code');
});

async function spawnOnboarding(t, { seeded }) {
  const { home, cwd } = await world(t);
  const bin = join(home, 'stub-bin');
  await mkdir(bin);
  await symlink(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git')); // the only binary on PATH: no provider, no kairo
  if (seeded) {
    const path = harnessHomePaths(home).codexModelsLastGoodPath;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: [{ id: 'gpt-5.6-luna' }] }));
  }
  const before = await tree(home);
  const env = { PATH: bin, HOME: home, HARNESS_HOME: home, CODEX_HOME: join(home, 'codex'), TMPDIR: home, GIT_CEILING_DIRECTORIES: home };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'onboarding', '--json', '--cwd', cwd], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(await tree(home), before, 'read-only');
  assert.equal(await readProjectStrategy(home, cwd), null);
  return JSON.parse(result.stdout);
}

test('the CLI reports default_team once persisted evidence seats a role, without writing, spawning providers or storing a strategy', async t => {
  const value = await spawnOnboarding(t, { seeded: true });
  assert.equal(value.state, 'default_team');
  assert.equal(value.defaultTeam.ok, true);
  assert.ok(value.defaultTeam.recommendedSeats + value.defaultTeam.provisionalSeats >= 1);
  assert.equal(value.defaultTeam.authorized, false);
  assert.equal(value.defaultTeam.git, true);
  assertDefaultTeamAsk(value.ask, { git: true });
});

test('the CLI keeps no_team with its exact text in an empty scratch home (readable preset, no seat)', async t => {
  const value = await spawnOnboarding(t, { seeded: false });
  assert.equal(value.state, 'no_team');
  assert.equal(value.ask, asks.no_team);
  assert.equal(value.defaultTeam.ok, true);
  assert.equal(value.defaultTeam.recommendedSeats + value.defaultTeam.provisionalSeats, 0);
});
test('conditional seats count for default team availability and launchability', async t => {
  const { home, cwd } = await world(t);
  const { result } = await run(home, cwd, { preset: presetOf({ conditional: [seat('Builder', true)] }) });
  assert.equal(result.state, 'default_team');
  assert.equal(result.defaultTeam.conditionalSeats, 1);
  assert.equal(result.defaultTeam.launchableSeats, 1);
  assert.equal(result.defaultTeam.authorized, false);
});
