// Legacy differential for the hook: with the contract inactive, or an older core, the hook that negotiates must produce the same
// effective launch as the hook of the T1 commit (da4056085) for the same input, and must run the same legacy processes apart
// from the two negotiation reads. The old hook and the old core are scratch extractions of fixed commits; this test needs them
// from git history, so it is skipped (not passed) where the history is not available. Nothing is written outside scratch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { matrixWorld, BUILDER_TEAM, ACTIVE, WORKTREE, scratch, coreEnv } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, normalized, routeArgvs, handedTask } from './live/support.js';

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
// S10 (R1): the prompt of a redirected wrapper launch no longer carries the task; the task is the hand-over bytes the prompt names. The comparison rejoins them (without the role and
// execution id lines the prompt already carries), so it still compares the effective launch: the task the wrapper receives is the legacy one, byte for byte.
const withHandedTask = launch => { const handed = handedTask(launch); return handed === undefined ? launch : { ...launch, prompt: launch.prompt + handed.replace(/^(?:kairo-role: [^\n]*\n)?Kairo-Execution-Id: [^\n]*\n/, '') }; };
const view = (w, out, legacyRoutesOnly = false) => normalized(JSON.parse(JSON.stringify({ launches: out.launches.map(withHandedTask), denied: out.outcomes.map(o => o.denied ?? null),
  routes: routeArgvs(out).filter(argv => !legacyRoutesOnly || !argv.includes('--launch-protocol')) }).replaceAll(w.dirs.project, '<project>')
  // G1 (intentional, additive): the current hook also writes the provider, the route effort and the route role as metadata lines of a bridge launch. Every
  // other byte of the launch is compared as before, so the differential still proves the effective launch is the legacy one apart from those lines.
  // L2 U1 (intentional, additive): the hook also hands the task over as data, so a bridge launch carries two reference lines (task file and its digest); the task bytes are unchanged.
  .replace(/kairo-(?:provider|effort|role|task-file|task-sha256): [^\\"]*\\n/g, '')));

const CASES = [
  ['contract disabled (inactive envelope), Builder team', BUILDER_TEAM, DISABLED, false],
  ['contract enabled without activation record (configured, not effective)', BUILDER_TEAM, ENABLED_NO_RECORD, false],
  ['no contract file, Reviewer team', undefined, 'rm', false, true],
  ['contract disabled while a provider is exhausted', BUILDER_TEAM, DISABLED, true],
];

for (const [name, team, contract, exhaust, containsReadOnly] of CASES) test(`legacy differential, current core: ${name}`, { skip }, async () => {
  const { oldRegister } = await extract();
  const build = async label => { const w = await side(label, team, contract === 'rm' ? undefined : contract, exhaust); if (contract === 'rm') rmSync(w.contractPath, { force: true }); return w; };
  const wOld = await build('diff-old-hook'), wNew = await build('diff-new-hook');
  // Billing (L11): a model-less launch inherits the parent model, which the current core reads from the exact parent message. The old
  // hook cannot hand the core that parent, so both sides run with the same included CLAUDE_CODE_SUBAGENT_MODEL (a precedence source that
  // stands before the parent model): billing admits the same launches on both sides and the differential compares routing only.
  const subagentEnv = w => ({ coreEnv: coreEnv(w.dirs, { CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-5-5' }) });
  const before = drive(wOld, { registerTs: oldRegister, options: {}, events: EVENTS(), ...subagentEnv(wOld) });
  const after = drive(wNew, { events: EVENTS(), ...subagentEnv(wNew) });
  assert.ok(negotiated(after).length >= 1 && negotiated(before).length === 0, 'the new hook negotiated, the old one never did');
  assert.ok(before.launches.length >= 4, 'the comparison covers real launches');
  const viewNew = view(wNew, after), viewOld = view(wOld, before);
  const events = EVENTS();
  const native = event => !/^(kairo-|review-|jd-)/.test(event.subagent_type);
  // The old hook launches every event (nothing is denied), so its launch list is aligned with the events. The new hook's launches are the events it did not deny, in order.
  assert.equal(viewOld.launches.length, events.length, 'the old hook launched every event');
  const keptEvents = events.map((_, i) => i).filter(i => viewNew.denied[i] === null);
  assert.equal(viewNew.launches.length, keptEvents.length);
  const expectedLaunches = keptEvents.map(i => viewOld.launches[i]);
  const expectedDenied = viewOld.denied.map((old, i) => viewNew.denied[i] === null ? old : viewNew.denied[i]);
  // L13 (R1, owner decision L10): a native Claude subagent (not a wrapper, not a gentle-ai actor) whose legacy route is not a valid ROUTED answer is denied by the closed X7 instead of
  // launching unchanged. Those events are the only denials: each must be such a native subagent.
  // L47: an inactive contract denies a launch that would reach a bridge wrapper (kairo-codex, the contained kairo-claude) before dispatch with `handover_unavailable` and the activation command;
  // such a launch is no longer a legacy launch, so it is the second kind of denial here (the wrapper runs only a hand-over, which exists only under an effective activation).
  const handoverDenied = [];
  events.forEach((event, i) => {
    if (viewNew.denied[i] === null) return;
    if (/^Launch denied \(handover_unavailable\): kairo-(?:codex|claude) runs only a task hand-over/.test(viewNew.denied[i])) {
      assert.match(viewNew.denied[i], /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/, `${event.subagent_type}: the denial names the activation command`);
      handoverDenied.push(i);
      return;
    }
    assert.match(viewNew.denied[i], /\(CONTAINMENT_UNVERIFIED, X7\)/, `${event.subagent_type}: the denial is the closed X7`);
    assert.ok(native(event), `${event.subagent_type}: only a native Claude subagent is denied here`);
  });
  if (containsReadOnly) {
    // L11 (N1): the legacy route answer carries the containment of a read-only role, so the Reviewer launch the old hook made natively runs through the contained kairo-claude wrapper.
    // That one launch is the only other difference; every other launch is identical.
    // L47: with the contract inactive that contained wrapper is denied before dispatch (handover_unavailable) instead of launched, so the read-only Reviewer event is the one handover denial.
    assert.deepEqual(handoverDenied, [events.findIndex(event => event.subagent_type === 'team-reviewer-codex')], 'the read-only Reviewer launch is denied before dispatch');
    assert.match(viewNew.denied[handoverDenied[0]], /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/, 'the contained wrapper is the one that needs the hand-over');
  }
  assert.deepEqual(viewNew, { ...viewOld, launches: expectedLaunches, denied: expectedDenied, routes: viewNew.routes }, 'the effective launches and denials are identical');
  assert.deepEqual(view(wNew, after, true).routes, view(wOld, before).routes, 'the legacy route reads (argv) are identical, one per launch that makes one');
});

test('legacy differential, older core (62a9dd6f8): negotiation is rejected as an unknown option; a native Claude subagent fails closed (L7 F2) and a gentle-ai actor is an availability denial (L12)', { skip }, async () => {
  const { oldRegister, oldBin } = await extract();
  const build = label => side(label, BUILDER_TEAM, ENABLED_NO_RECORD, false);
  const wOld = await build('diff-oldcore-old-hook'), wNew = await build('diff-oldcore-new-hook');
  const before = drive(wOld, { registerTs: oldRegister, options: {}, kairoBin: oldBin, events: EVENTS() });
  const after = drive(wNew, { kairoBin: oldBin, events: EVENTS() });
  assert.ok(negotiated(after).length >= 1);
  // Owner decision L12 changed this expectation: the new hook used to launch what the old hook launched against the older core (the
  // core's unusable check-agent answer failed open). The older core cannot parse the parent flags the hook passes for billing, so it
  // gives no usable verdict, and "Respuesta inválida del core: Bloquear" / "No permitir reintentos que omitan las validaciones" deny
  // every Agent launch with an incompatible-core diagnostic. The old hook against the older core is unchanged.
  assert.ok(before.launches.length >= 4, 'the old hook still launches against the older core');
  assert.deepEqual(after.launches, [], 'nothing reaches the host through the new hook');
  // L7 (F2): an older core is no legacy route for a native Claude subagent: it is denied by the closed X7 before the billing check is even asked, and nothing was recorded as a launch.
  // A gentle-ai actor is not a native subagent and keeps the L12 availability denial.
  const events = EVENTS();
  assert.equal(after.outcomes.length, events.length);
  events.forEach((event, index) => {
    const denied = after.outcomes[index].denied ?? '';
    if (['review-risk', 'jd-judge-a'].includes(event.subagent_type)) assert.match(denied, /^Kairo is unavailable, so this Agent launch was blocked \(not a billing decision\): kairo team check-agent does not support the option --session-id: the installed Kairo core is older than this kairo-router plugin\..*Fix: update the Kairo core/, event.subagent_type);
    else assert.match(denied, /\(CONTAINMENT_UNVERIFIED, X7\)/, `${event.subagent_type}: a native Claude subagent is denied, never launched on the legacy route`);
  });
});

test('older core with a task-marked reviewer and an enabled file (S5): the launch is an availability denial (L12), never an unverified launch', { skip }, async () => {
  const { oldBin } = await extract();
  const w = await side('diff-oldcore-s5', undefined, ENABLED_NO_RECORD, false);
  const event = agentEvent('review-risk', { prompt: reviewPrompt() });
  const out = drive(w, { kairoBin: oldBin, events: [event] });
  // L12 changed this expectation: the launch used to be the legacy launch through the check's fail-open path. The older core cannot parse
  // the parent flags, so the launch is now an availability denial (incompatible core), never a launch with an unverified model.
  assert.deepEqual(out.launches, []);
  assert.match(out.outcomes[0].denied ?? '', /^Kairo is unavailable, so this Agent launch was blocked \(not a billing decision\): kairo team check-agent does not support the option --session-id/);
});
