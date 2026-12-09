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

// Owner decision 2026-12-07 (independence ladder): another provider first; with no other provider a DIFFERENT model of the Builder's provider
// reviews (alternative independence, never the Builder's own model); with no such model the seat stays empty and the mandatory review stays
// pending, without blocking any other seat. Covered for HIGH, MEDIUM and LOW.
const LEVELS = ['high', 'medium', 'low'];
const CLAUDE_ONLY = { claude: ['claude-haiku-8-1', 'claude-sonnet-8-1', 'claude-opus-8-2'], codex: [],
  aaModels: [aa('claude-haiku-8-1', 60), aa('claude-sonnet-8-1', 70), aa('claude-opus-8-2', 80)] };
const CODEX_ONLY = { claude: [], codex: ['gpt-c1', 'gpt-c2', 'gpt-c3', 'gpt-c4', 'gpt-c5'],
  aaModels: [aa('gpt-c1', 55), aa('gpt-c2', 65), aa('gpt-c3', 75), aa('gpt-c4', 60), aa('gpt-c5', 70)] };
const CLAUDE_ONE_MODEL = { claude: ['claude-opus-8-2'], codex: [], aaModels: [aa('claude-opus-8-2', 80)] };
const BOTH = { claude: ['claude-haiku-8-1', 'claude-opus-8-2'], codex: ['gpt-c1', 'gpt-c2'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('gpt-c1', 55), aa('gpt-c2', 54)] };
const REVIEW_SEATS = ['Reviewer', 'Security Reviewer', 'Quality Lead'];

/** A project with a linked task, active admission and the official team selected, plus the account world; returns the preset `team default --level medium --json` prints. */
async function operate(t, world, level = 'medium') {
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
  await runTeamCli({ teamAction: 'default', json: true, presetLevel: level, cwd: home }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, world.claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(world) } });
  process.exitCode = previous;
  const preset = JSON.parse(lines.join('\n'));
  const route = (role) => readTeamRoute({ role, cwd: root, homeDir: home, taskId: 'task-1', admissionContract: 1 },
    { officialTeamState: { approval: { state: 'valid', approvalFingerprint: 'approved-fixture' }, preset }, env: { HOME: home } });
  return { preset, route };
}
const seatOf = (preset, role) => preset.seats.find((seat) => seat.role === role);
const builderModel = (preset) => seatOf(preset, 'Builder').modelId;

for (const level of LEVELS) {
  test(`mono-provider (only codex, ${level}): Reviewer, Security Reviewer and Quality Lead take a different model of the Builder's provider, labelled alternative`, async (t) => {
    const { preset, route } = await operate(t, CODEX_ONLY, level);
    assert.deepEqual(preset.seats.filter((seat) => !seat.available).map((seat) => seat.role), [], 'every seat is filled');
    for (const role of REVIEW_SEATS) {
      const seat = seatOf(preset, role);
      assert.equal(seat.provider, 'codex');
      assert.notEqual(seat.modelId, builderModel(preset), `${role} is never the Builder's own model`);
      assert.deepEqual(seat.independence, { level: 'alternative', basis: 'same provider, different model' }, `${role} says it is not provider-level independence`);
    }
    assert.equal(preset.reviewIndependence.satisfied, true);
    assert.equal(preset.reviewIndependence.level, 'alternative');
    assert.match(preset.reviewIndependence.note, /not provider-level independence/);
    const builder = await route('Builder');
    assert.equal(builder.decision, 'ROUTED');
    assert.equal(builder.provider, 'codex');
    assert.equal(builder.effort, seatOf(preset, 'Builder').configuration.effort);
    const reviewer = await route('Reviewer');
    assert.equal(reviewer.decision, 'ROUTED');
    assert.equal(reviewer.model.modelId, seatOf(preset, 'Reviewer').modelId);
    assert.notEqual(reviewer.model.modelId, builder.model.modelId);
  });

  test(`mono-provider (only claude, ${level}): the review seats are seated alternative; a seat the model cap leaves empty says the cap, not independence`, async (t) => {
    const { preset } = await operate(t, CLAUDE_ONLY, level);
    for (const role of ['Reviewer', 'Security Reviewer']) {
      const seat = seatOf(preset, role);
      assert.equal(seat.provider, 'claude');
      assert.notEqual(seat.modelId, builderModel(preset));
      assert.equal(seat.independence.level, 'alternative');
    }
    // Three models hold at most two roles each, so nine seats cannot all be filled: the empty ones name the cap.
    const quality = seatOf(preset, 'Quality Lead');
    if (!quality.available) assert.equal(quality.reasonCode, 'model_cap');
    for (const seat of preset.seats.filter((row) => !row.available)) assert.equal(seat.reasonCode, 'model_cap', `${seat.role} is empty for the cap only`);
  });

  test(`mono-provider (one model only, ${level}): no different model exists, so the review seats stay empty (acceptance pending) and the Builder still routes`, async (t) => {
    const { preset, route } = await operate(t, CLAUDE_ONE_MODEL, level);
    for (const role of REVIEW_SEATS) {
      const seat = seatOf(preset, role);
      assert.equal(seat.available, false);
      assert.equal(seat.reasonCode, 'reviewer_independence');
      assert.match(seat.reason, /acceptance of the mandatory review stays pending/);
    }
    assert.equal(preset.reviewIndependence.satisfied, false);
    assert.equal(preset.reviewIndependence.reasonCode, 'reviewer_unseated');
    assert.match(preset.reviewIndependence.reason, /acceptance of the mandatory review stays pending/);
    const builder = await route('Builder');
    assert.equal(builder.decision, 'ROUTED', 'other authorized work is not blocked');
    const reviewer = await route('Reviewer');
    assert.equal(reviewer.decision, 'OFFICIAL_TEAM_BLOCKED');
    assert.equal(reviewer.reasonCode, 'reviewer_independence');
    assert.deepEqual([reviewer.provider, reviewer.model], [null, null]);
  });

  test(`multi-provider (${level}): another provider is preferred and labelled so; the Reviewer routes on the provider that is not the Builder's`, async (t) => {
    const { preset, route } = await operate(t, BOTH, level);
    assert.equal(preset.reviewIndependence.satisfied, true);
    assert.equal(preset.reviewIndependence.level, 'preferred');
    const builder = await route('Builder');
    const reviewer = await route('Reviewer');
    assert.equal(builder.decision, 'ROUTED');
    assert.equal(reviewer.decision, 'ROUTED');
    assert.notEqual(reviewer.provider, builder.provider);
    assert.equal(preset.reviewIndependence.reviewerProvider, reviewer.provider);
    assert.equal(preset.reviewIndependence.builderProvider, builder.provider);
    for (const role of REVIEW_SEATS) {
      assert.equal(seatOf(preset, role).provider, reviewer.provider, `${role} is on the independent provider`);
      assert.equal(seatOf(preset, role).independence.level, 'preferred');
    }
  });
}
