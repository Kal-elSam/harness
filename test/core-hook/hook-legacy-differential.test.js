// Legacy differential for the hook: with the contract inactive, or an older core, the hook that negotiates must produce the same
// effective launch as the hook of the T1 commit (da4056085) for the same input, and must run the same legacy processes apart
// from the two negotiation reads. The old hook and the old core are scratch extractions of fixed commits; this test needs them
// from git history, so it is skipped (not passed) where the history is not available. Nothing is written outside scratch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { matrixWorld, BUILDER_TEAM, ACTIVE, WORKTREE, scratch } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, normalized, routeArgvs } from './live/support.js';

guardActiveCheckouts();

const OLD_HOOK_COMMIT = 'da4056085', OLD_CORE_COMMIT = '62a9dd6f8';
const has = commit => { try { execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: WORKTREE, stdio: 'ignore' }); return true; } catch { return false; } };
const HISTORY = has(OLD_HOOK_COMMIT) && has(OLD_CORE_COMMIT);
const skip = HISTORY ? false : `commits ${OLD_HOOK_COMMIT} and ${OLD_CORE_COMMIT} are not in this clone`;

const HOOK_DIR = 'integrations/claude-code/kairo-router/hooks';
let extracted;
async function extract() {
  if (extracted) return extracted;
  const dirs = await scratch('differential-old');
  const hookDir = join(dirs.root, 'oldhook');
  mkdirSync(hookDir);
  for (const file of ['register.ts', 'pane.ts']) writeFileSync(join(hookDir, file), execFileSync('git', ['show', `${OLD_HOOK_COMMIT}:${HOOK_DIR}/${file}`], { cwd: WORKTREE, maxBuffer: 1 << 26 }));
  const coreDir = join(dirs.root, 'oldcore');
  mkdirSync(coreDir);
  const archive = spawnSync('sh', ['-c', `git archive ${OLD_CORE_COMMIT} | tar -x -C ${JSON.stringify(coreDir)}`], { cwd: WORKTREE, encoding: 'utf8' });
  assert.equal(archive.status, 0, archive.stderr);
  symlinkSync(join(WORKTREE, 'node_modules'), join(coreDir, 'node_modules'));
  extracted = { oldRegister: join(hookDir, 'register.ts'), oldBin: join(coreDir, 'bin', 'kairo.js') };
  return extracted;
}

const DISABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: false };
const ENABLED_NO_RECORD = { ...ACTIVE, activation: undefined };
const MODEL_OPUS = { model: 'opus' };
const EVENTS = () => [agentEvent('team-builder'), agentEvent('team-builder-codex'), agentEvent('team-builder', MODEL_OPUS), agentEvent('team-reviewer-codex', { prompt: reviewPrompt() }),
  agentEvent('review-risk', { prompt: reviewPrompt() }), agentEvent('jd-judge-a')];

/** Same scratch world, built the same way, for each of the two sides. */
async function side(label, team, contract, exhaust) {
  const w = await matrixWorld(label, { team });
  if (contract) await w.setContract(contract);
  if (exhaust) await w.exhaust('codex', 'sol');
  return w;
}
const view = (w, out, legacyRoutesOnly = false) => normalized(JSON.parse(JSON.stringify({ launches: out.launches, denied: out.outcomes.map(o => o.denied ?? null),
  routes: routeArgvs(out).filter(argv => !legacyRoutesOnly || !argv.includes('--launch-protocol')) }).replaceAll(w.dirs.project, '<project>')));

const CASES = [
  ['contract disabled (inactive envelope), Builder team', BUILDER_TEAM, DISABLED, false],
  ['contract enabled without activation record (configured, not effective)', BUILDER_TEAM, ENABLED_NO_RECORD, false],
  ['no contract file, Reviewer team', undefined, 'rm', false],
  ['contract disabled while a provider is exhausted', BUILDER_TEAM, DISABLED, true],
];

for (const [name, team, contract, exhaust] of CASES) test(`legacy differential, current core: ${name}`, { skip }, async () => {
  const { oldRegister } = await extract();
  const build = async label => { const w = await side(label, team, contract === 'rm' ? undefined : contract, exhaust); if (contract === 'rm') rmSync(w.contractPath, { force: true }); return w; };
  const wOld = await build('diff-old-hook'), wNew = await build('diff-new-hook');
  const before = drive(wOld, { registerTs: oldRegister, options: {}, events: EVENTS() });
  const after = drive(wNew, { events: EVENTS() });
  assert.ok(negotiated(after).length >= 1 && negotiated(before).length === 0, 'the new hook negotiated, the old one never did');
  assert.ok(before.launches.length >= 4, 'the comparison covers real launches');
  assert.deepEqual(view(wNew, after), { ...view(wOld, before), routes: view(wNew, after).routes }, 'the effective launches and denials are identical');
  assert.deepEqual(view(wNew, after, true).routes, view(wOld, before).routes, 'the legacy route reads (argv) are identical, one per launch that makes one');
});

test('legacy differential, older core (62a9dd6f8): negotiation is rejected as an unknown option and the launches equal the old hook\'s', { skip }, async () => {
  const { oldRegister, oldBin } = await extract();
  const build = label => side(label, BUILDER_TEAM, ENABLED_NO_RECORD, false);
  const wOld = await build('diff-oldcore-old-hook'), wNew = await build('diff-oldcore-new-hook');
  const before = drive(wOld, { registerTs: oldRegister, options: {}, kairoBin: oldBin, events: EVENTS() });
  const after = drive(wNew, { kairoBin: oldBin, events: EVENTS() });
  assert.ok(negotiated(after).length >= 1);
  assert.deepEqual(view(wNew, after).launches, view(wOld, before).launches, 'the effective launches are identical to the old hook against the older core');
  assert.deepEqual(view(wNew, after).denied, view(wOld, before).denied);
  assert.deepEqual(view(wNew, after, true).routes, view(wOld, before).routes);
});

test('older core with a task-marked reviewer and an enabled file (S5): the launch is the legacy launch, not a denial', { skip }, async () => {
  const { oldBin } = await extract();
  const w = await side('diff-oldcore-s5', undefined, ENABLED_NO_RECORD, false);
  const event = agentEvent('review-risk', { prompt: reviewPrompt() });
  const out = drive(w, { kairoBin: oldBin, events: [event] });
  assert.deepEqual(out.launches, [event]);
  assert.equal(out.outcomes[0].denied, null);
});
