// Shared fixtures of the 03A launch 4 tests (no test in this file). Synthetic worlds, isolated homes, no provider call.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';

export const mk = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  intelligenceIndex: 50, codingIndex: 90, gpqa: 0.8, hle: 0.7, priceInputPerMTok: 1, priceOutputPerMTok: 1, ...extra });
export const sonnet = mk('claude', 'claude-sonnet-5-5'), codexS = mk('codex', 'codex-s');
const references = Array.from({ length: 4 }, (_, index) => mk('claude', `claude-haiku-1-${index}`, { intelligenceIndex: 10 + index, codingIndex: 10 + index }));
const ROLES = ['Builder', 'Reviewer', 'Security Reviewer'];
export const team = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended' },
  { role: 'Security Reviewer', model: sonnet, assignmentSource: 'recommended' }];
export const base = () => ({ models: [sonnet, codexS, ...references], eligibility: { claude: { ok: true }, codex: { ok: true } },
  providerCapacity: { claude: {}, codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } },
  modelEntitlement: { claude: Object.fromEntries(['claude-sonnet-5-5', ...references.map(row => row.modelId)].map(id => [id, { status: 'allowed', reason: null }])) },
  strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: team }, roleCapabilities: Object.fromEntries(ROLES.map(role => [role, { required: ['reasoning'] }])) });
const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const entry = row => ({ candidateKey: row.candidateKey, adapterId: row.adapterId, modelId: row.modelId, displayName: row.modelId, accessMode: 'automatic',
  entitlement: row.adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...EVIDENCE.qualified }); // 03B: benchmark evidence the scorer qualifies; intelligence alone is below_role_floor, which blocks the seat

export async function cacheWorld(t, { team = team_(), providers = ['codex', 'claude'] } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l4-route-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), home = join(dir, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: team });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  const window = percent => ({ quotaRemainingPercent: percent, quotaWindows: [{ kind: '5h', remainingPercent: percent, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
    { kind: 'weekly', remainingPercent: Math.max(percent, 50), resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models: [codexS, sonnet].filter(row => providers.includes(row.adapterId)).map(entry),
    roles: { Builder: { pool: [entry(codexS)] }, Reviewer: { pool: [entry(sonnet)] }, 'Security Reviewer': { pool: [entry(sonnet)] } },
    eligibility: Object.fromEntries(providers.map(id => [id, { ok: true }])),
    modelEntitlement: { claude: { 'claude-sonnet-5-5': { status: 'allowed', reason: null } } },
    providerCapacity: Object.fromEntries(providers.map(id => [id, window(90)])) }));
  return (args, deps = {}) => readTeamRoute({ cwd: root, homeDir: home, ...args }, { teamProviders: providers, now: () => Date.now(), listRunRecords: async () => [], ...deps });
}
function team_() {
  return [{ role: 'Builder', model: entry(codexS), assignmentSource: 'recommended' }, { role: 'Reviewer', model: entry(sonnet), assignmentSource: 'recommended' },
    { role: 'Security Reviewer', model: entry(sonnet), assignmentSource: 'recommended' }];
}
export const linkedAuthorship = (extra = {}) => ({ taskIdStatus: 'linked', coverage: 'window', unknownProviderWriters: 0, relatedAnomalies: [], excludedProviders: ['codex'], unattributedWrites: [],
  writers: [{ provider: 'codex', executionId: 'exec-1', source: ['ledger'], requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' }], ...extra });
export const activeGate = (authorship, extra = {}) => async () => ({ applicable: true, decision: 'ADMITTED', taskId: 'task-1', contract: { state: 'active' },
  excludedProviders: authorship.excludedProviders, unknownProviderWriters: authorship.unknownProviderWriters, ...extra });

