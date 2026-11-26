// A persisted account world for `kairo team default` tests (Official Team Readiness T8, T9): every provider reader is a fixture
// under a scratch HOME (Claude entitlement cache, stored Codex model/list, model-intelligence snapshot, usage samples, stored
// Anthropic published pages). No provider CLI, no network, no model call, no probe.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTeamCli } from '../../src/global/team/team-cli.js';
import { createConversationService } from '../../src/global/team/service.js';
import { harnessHomePaths } from '../../src/global/paths.js';
import { appendUsageSamples } from '../../src/global/observability/usage-samples.js';
import { writeClaudeEntitlementCache } from '../../src/global/observability/claude-entitlement-store.js';
import { PUBLISHED_SCHEMA, publishedDocsPath } from '../../src/global/catalog/adapters/anthropic-docs.js';

export const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

export async function scratch(t, prefix = 'kairo-official-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** One Artificial Analysis row with every index the fixtures need; `price` is [input, output] per MTok. */
export const aa = (slug, score, { price = [1, 1], ...extra } = {}) => ({
  slug, name: slug, creator: null, intelligenceIndex: score, codingIndex: score + 30, mathIndex: score, agenticIndex: score,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: price[0], priceOutputPerMTok: price[1], ...extra
});

const codexUsage = (now) => ({
  status: 'measured', source: 'codex app-server account/rateLimits/read', ordinaryUsageAllowed: true,
  windows: [
    { name: '5h', usedPercent: 57, remainingPercent: 43, windowDurationMins: 300, resetsAt: (now + 2 * HOUR) / 1000, resetsAtIso: iso(now + 2 * HOUR) },
    { name: 'weekly', usedPercent: 12, remainingPercent: 88, windowDurationMins: 10080, resetsAt: (now + 3 * 24 * HOUR) / 1000, resetsAtIso: iso(now + 3 * 24 * HOUR) }
  ]
});
const claudeUsage = (now) => ({
  status: 'measured', source: 'claude -p "/usage" (local_command, zero-cost)',
  windows: [
    { label: 'Current session', usedPercent: 10, remainingPercent: 90, resetsAt: iso(now + 3 * HOUR) },
    { label: 'Current week (all models)', usedPercent: 8, remainingPercent: 92, resetsAt: iso(now + 4 * 24 * HOUR) }
  ]
});

/**
 * Seeds the world. `codex` entries are ids or full model/list rows (for example `{ id, upgrade }`); `published` is the stored
 * Anthropic pages document (`{ entries, lifecycle }`), written only when given. `now` dates every record (default: the fixed NOW); a
 * spawned CLI runs on the real clock, so its world is seeded with `Date.now()`.
 */
export async function seedWorld(home, { claude = [], codex = [], aaModels = null, published = null } = {}, { now = NOW } = {}) {
  const paths = harnessHomePaths(home);
  await mkdir(paths.root, { recursive: true });
  if (claude.length) {
    await writeClaudeEntitlementCache(home, { fetchedAt: iso(now - HOUR), subscriptionType: 'pro',
      models: Object.fromEntries(claude.map((id) => [id, { status: 'allowed', probedAt: iso(now - HOUR) }])) });
  }
  if (codex.length) {
    await writeFile(paths.codexModelsLastGoodPath, JSON.stringify({ savedAt: now - 3 * HOUR,
      models: codex.map((row) => (typeof row === 'string' ? { id: row } : row)) }));
  }
  if (aaModels) await writeFile(paths.modelIntelligencePath, JSON.stringify({ fetchedAt: iso(now - HOUR), models: aaModels }));
  if (published) {
    const path = publishedDocsPath(home);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: PUBLISHED_SCHEMA, fetchedAt: iso(now - HOUR), ...published }));
  }
  const at = now - 5 * 60_000;
  await appendUsageSamples(home, 'codex', codexUsage(now), { now: () => at });
  await appendUsageSamples(home, 'claude', claudeUsage(now), { now: () => at });
}

/** An independent Terminal-Bench row for every model with an AA row (the Builder and the Test Repro Runner need terminal evidence). */
export function terminalBenchFor({ claude = [], codex = [], aaModels = [] }) {
  const slugs = new Set((aaModels ?? []).map((row) => row.slug));
  const ids = (list) => list.map((row) => (typeof row === 'string' ? row : row.id));
  const scores = [...ids(claude).map((modelId) => ({ adapterId: 'claude', modelId })), ...ids(codex).map((modelId) => ({ adapterId: 'codex', modelId }))]
    .filter((row) => slugs.has(row.modelId)).map((row) => ({ ...row, value: 60, agent: 'fixture agent', effort: 'max' }));
  return scores.length ? [{ source: 'tbench-leaderboard', url: 'https://www.tbench.ai/', retrieved: '2026-11-16', benchmark: 'terminal-bench', benchmarkVersion: '4.1', caveat: 'fixture', scores }] : [];
}

/** The real service in account scope, as the CLI builds it, with only the Claude catalog read replaced. */
export function serviceFor(home, claude) {
  return createConversationService({
    homeDir: home, now: () => NOW, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {},
    resolveRoot: async () => { throw new Error('the default preset must not resolve a project root'); },
    readClaudeModels: () => ({ status: 'documented', models: claude.map((id) => ({ id })) })
  });
}

/**
 * `kairo team default --json` through the public CLI entry on the seeded world; returns the parsed JSON it printed. `env` is the
 * process environment the command sees (default: none, so no active host); `roleHost` is the `--host` option; `json: false` returns
 * the text output instead.
 */
export async function runDefault(t, world, { terminalBench = true, env = {}, roleHost = null, json = true } = {}) {
  const home = await scratch(t);
  await seedWorld(home, world);
  const lines = [];
  const previous = process.exitCode;
  await runTeamCli({ teamAction: 'default', json, cwd: home, ...(roleHost ? { roleHost } : {}) }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, world.claude ?? []), now: () => NOW, env, userHome: home,
    defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBench ? terminalBenchFor(world) : [] }
  });
  process.exitCode = previous;
  return json ? JSON.parse(lines.join('\n')) : lines.join('\n');
}
