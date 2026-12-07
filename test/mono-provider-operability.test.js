// Mono-provider and multi-provider operability (owner priorities 2026-12-07): the existing selector and the existing official route, nothing new.
// `kairo team default --level medium` forms the team, then the Builder and the Reviewer are routed from that exact preset. Offline: a scratch HOME
// per world (test/helpers/official-team-world.js); no provider CLI, no network, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { NOW, aa, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';

const CLAUDE_ONLY = { claude: ['claude-haiku-8-1', 'claude-sonnet-8-1', 'claude-opus-8-2'], codex: [],
  aaModels: [aa('claude-haiku-8-1', 60), aa('claude-sonnet-8-1', 70), aa('claude-opus-8-2', 80)] };
const CODEX_ONLY = { claude: [], codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('gpt-c1', 55), aa('gpt-c2', 65), aa('gpt-c3', 75)] };
const BOTH = { claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-c1', 'gpt-c2'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('gpt-c1', 55), aa('gpt-c2', 54)] };
const INDEPENDENCE_SEATS = ['Reviewer', 'Security Reviewer', 'Quality Lead'];

/** A project with a linked task, active admission and the official team selected, plus the account world; returns the preset `team default --level medium --json` prints. */
async function operate(t, world) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-mono-provider-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  execFileSync('git', ['init', '-q', root], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nImplement the fixture.\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(),
    artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const contract = admissionContractPath(home, root);
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(contract, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
  await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  await seedWorld(home, world);
  const lines = [];
  const previous = process.exitCode;
  await runTeamCli({ teamAction: 'default', json: true, presetLevel: 'medium', cwd: home }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, world.claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(world) } });
  process.exitCode = previous;
  const preset = JSON.parse(lines.join('\n'));
  const route = (role) => readTeamRoute({ role, cwd: root, homeDir: home, taskId: 'task-1', admissionContract: 1 },
    { officialTeamState: { approval: { state: 'valid', approvalFingerprint: 'approved-fixture' }, preset }, env: { HOME: home } });
  return { preset, route };
}
const seatOf = (preset, role) => preset.seats.find((seat) => seat.role === role);

for (const [name, world, only] of [['only claude available', CLAUDE_ONLY, 'claude'], ['only codex available', CODEX_ONLY, 'codex']]) {
  test(`mono-provider (${name}): every seat that needs no second provider is filled and the Builder routes`, async (t) => {
    const { preset, route } = await operate(t, world);
    const empty = preset.seats.filter((seat) => !seat.available).map((seat) => seat.role).sort();
    assert.deepEqual(empty, [...INDEPENDENCE_SEATS].sort(), 'only the independence-bound seats are empty');
    for (const seat of preset.seats.filter((row) => row.available)) assert.equal(seat.provider, only, `${seat.role} is seated on ${only}`);
    const builder = await route('Builder');
    assert.equal(builder.decision, 'ROUTED');
    assert.equal(builder.provider, only);
    assert.equal(builder.model.modelId, seatOf(preset, 'Builder').modelId);
    assert.equal(builder.effort, seatOf(preset, 'Builder').configuration.effort);
  });

  test(`mono-provider (${name}): independence-bound seats stay empty with the independence reason and never route on the Builder's provider`, async (t) => {
    const { preset, route } = await operate(t, world);
    for (const role of INDEPENDENCE_SEATS) {
      const seat = seatOf(preset, role);
      assert.equal(seat.available, false, `${role} is not seated`);
      assert.equal(seat.reasonCode, 'reviewer_independence', `${role} says why`);
      assert.match(seat.reason, new RegExp(`other than the Builder's \\(${only}\\)`), `${role} names the Builder's provider`);
    }
    assert.equal(preset.reviewIndependence.satisfied, false);
    assert.equal(preset.reviewIndependence.reasonCode, 'reviewer_unseated');
    assert.equal(preset.reviewIndependence.builderProvider, only);
    const reviewer = await route('Reviewer');
    assert.equal(reviewer.decision, 'OFFICIAL_TEAM_BLOCKED');
    assert.equal(reviewer.reasonCode, 'reviewer_independence');
    assert.deepEqual([reviewer.provider, reviewer.model], [null, null]);
  });
}

test('multi-provider (both available): independence is satisfied and the Reviewer routes on the provider that is not the Builder\'s', async (t) => {
  const { preset, route } = await operate(t, BOTH);
  assert.equal(preset.reviewIndependence.satisfied, true);
  const builder = await route('Builder');
  const reviewer = await route('Reviewer');
  assert.equal(builder.decision, 'ROUTED');
  assert.equal(reviewer.decision, 'ROUTED');
  assert.notEqual(reviewer.provider, builder.provider);
  assert.equal(preset.reviewIndependence.reviewerProvider, reviewer.provider);
  assert.equal(preset.reviewIndependence.builderProvider, builder.provider);
  for (const role of INDEPENDENCE_SEATS) assert.equal(seatOf(preset, role).provider, reviewer.provider, `${role} is on the independent provider`);
});
