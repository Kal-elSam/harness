// Shared fixture of the stage 03A official approval tests: the account world of the official team, `kairo team default` through the public CLI
// entry on a scratch home, and an approved team. Offline: no provider CLI, no network, no inference; never approves a real team.
import assert from 'node:assert/strict';
import { NOW, aa, scratch, seedWorld, serviceFor, terminalBenchFor } from './official-team-world.js';
import { runTeamCli } from '../../src/global/team/team-cli.js';
import { harnessHomePaths } from '../../src/global/paths.js';

const PUBLISHED = { entries: [{ id: 'claude-opus-8-2', displayName: 'Claude Opus 8.2', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', contextWindow: 1000000 }], lifecycle: [] };
export const world = () => ({
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED
});
export const evidence = w => ({ officialSnapshots: [], independentSnapshots: terminalBenchFor(w) });
export { NOW, serviceFor };

/** One `kairo team ...` call through the public CLI entry on the seeded account world of `home`. */
export async function team(home, options) {
  const lines = [];
  const previous = process.exitCode;
  process.exitCode = undefined;
  await runTeamCli({ json: true, cwd: home, ...options }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, world().claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: evidence(world())
  });
  const exitCode = process.exitCode ?? 0;
  process.exitCode = previous;
  return { exitCode, out: options.json === false ? null : JSON.parse(lines.join('\n')), text: lines.join('\n') };
}
export const approvalPath = home => harnessHomePaths(home).officialTeamApprovalPath;

/** A scratch home with the official team of `world()` approved (preview, then `--yes --fingerprint`). */
export async function approved(t) {
  const home = await scratch(t, 'kairo-03a-policy-');
  await seedWorld(home, world());
  const shown = (await team(home, { teamAction: 'default', defaultAction: 'approve' })).out;
  const confirmed = await team(home, { teamAction: 'default', defaultAction: 'approve', yes: true, fingerprint: shown.approvalFingerprint });
  assert.equal(confirmed.exitCode, 0, JSON.stringify(confirmed.out));
  return { home, shown };
}
