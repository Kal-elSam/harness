import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { fixture, tree } from './team-route-fixture.test.js';
import { resolveActiveHost, hostAllowsProvider } from '../src/global/hosts/active-host.js';
import { createToolHandlers } from '../src/global/mcp/kairo-mcp.js';
import { createConversationDelegateHandlers } from '../src/global/mcp/conversation-delegate-tools.js';
import { collectRolePicks } from '../src/global/hosts/picks.js';
import { createConversationService } from '../src/global/team/service.js';
import { getHost } from '../src/global/hosts/registry.js';
import { applyRoleFiles, retireRoleFiles } from '../src/global/hosts/plan.js';
import { EVIDENCE, scoredModels } from './helpers/synthetic-evidence.js';

// The rows carry benchmark evidence the real scorer qualifies (03B: an approved seat is not a qualified model); the cached-CLI worlds use `cacheScored` for the same reason.
const codex = { adapterId: 'codex', modelId: 'gpt-a', accessMode: 'automatic', utility: 1, ...EVIDENCE.qualified };
const claude = { adapterId: 'claude', modelId: 'claude-haiku-1-1', accessMode: 'automatic', utility: 5, ...EVIDENCE.qualified };
const cacheScored = f => f.cache({ models: scoredModels(f.inputs.models), roles: { Builder: { pool: scoredModels(f.inputs.roles.Builder.pool) } } });
const strategy = { status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: claude }] };
const inputs = { role: 'Builder', strategy, eligibility: { claude: { ok: true }, codex: { ok: true } },
  models: [claude, codex], pool: [claude, codex], ledger: [], providerCapacity: {
    claude: { quotaRemainingPercent: 80 }, codex: { quotaRemainingPercent: 80 }
  } };

test('G1: Gentle Shell identity requires an explicit host or environment binding', () => {
  assert.deepEqual(resolveActiveHost({ host: 'gentle-shell' }), {
    id: 'gentle-shell', source: 'explicit', model: null
  });
  assert.deepEqual(resolveActiveHost({ env: { KAIRO_HOST: 'gentle-shell', CODEX_THREAD_ID: 'parent', CLAUDECODE: '1' } }), {
    id: 'gentle-shell', source: 'binding', model: null
  });
  assert.equal(resolveActiveHost({ host: 'gentle-shell', env: { KAIRO_HOST: 'codex' } }).id, 'gentle-shell');
  assert.equal(resolveActiveHost({ env: { GENTLE_PI_AGENTS_CHILD: '1', GENTLE_SHELL_HOME: '/installed', MODEL: 'some-model' } }).id, null);
  assert.throws(() => resolveActiveHost({ host: 'pi' }), { code: 'unsupported_host' });
});

test('G1: Gentle Shell identity never claims an executable provider or mutates the team', () => {
  const host = resolveActiveHost({ host: 'gentle-shell' });
  for (const provider of ['claude', 'codex', 'opencode-go', 'opencode-zen', 'pi', 'unknown']) {
    assert.equal(hostAllowsProvider(host, provider), false, provider);
  }
  const before = JSON.stringify(inputs);
  const route = resolveProjectRoute({ ...inputs, activeHost: host });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.host.id, 'gentle-shell');
  assert.equal(route.provider, null);
  assert.equal(route.model, null);
  assert.equal(route.suggestedAlternative, null);
  assert.equal(JSON.stringify(inputs), before);
});

test('G1: cached CLI accepts Gentle Shell bindings but never launches or writes', async t => {
  const f = await fixture(t);
  await f.cache();
  const before = await tree(f.home);
  const explicit = f.cli('--role', 'Builder', '--host', 'gentle-shell');
  const bound = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', 'Builder', '--cwd', f.cwd, '--json'], {
    env: { ...process.env, HARNESS_HOME: f.home, KAIRO_HOST: 'gentle-shell' }, encoding: 'utf8'
  });
  for (const [result, source] of [[explicit, 'explicit'], [bound, 'binding']]) {
    assert.equal(result.status, 0, result.stderr);
    const route = JSON.parse(result.stdout);
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
    assert.deepEqual(route.host, { id: 'gentle-shell', source, model: null });
    assert.equal(route.provider, null);
    assert.equal(route.model, null);
    assert.deepEqual(await tree(f.home), before);
  }
  const forced = f.cli('--role', 'Builder', '--host', 'gentle-shell', '--provider', 'codex');
  assert.notEqual(forced.status, 0);
  assert.equal(JSON.parse(forced.stdout).code, 'host_provider_unavailable');
  assert.deepEqual(await tree(f.home), before);
});

// Stage 02 S5 (Unit 5): Codex CLI reaches Claude through the governed external adapter (kairo team exec), never a native Codex agent;
// the host boundary still excludes a provider no admitted transport reaches (OpenCode Go from Codex).
const go = { adapterId: 'opencode-go', modelId: 'glm-a', accessMode: 'automatic', utility: 5, ...EVIDENCE.qualified };
const goInputs = { ...inputs, strategy: { ...strategy, projectTeam: [{ role: 'Builder', model: go }] }, models: [go, codex], pool: [go, codex],
  teamProviders: ['opencode-go', 'codex'],
  eligibility: { 'opencode-go': { ok: true }, codex: { ok: true } }, providerCapacity: { 'opencode-go': { quotaRemainingPercent: 80 }, codex: { quotaRemainingPercent: 80 } } };

test('S1/S3: Codex host routes the approved Claude seat through the governed external adapter without mutating the shared approved team', () => {
  const before = JSON.stringify(inputs);
  const route = resolveProjectRoute({ ...inputs, activeHost: 'codex' });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.equal(route.transport.kind, 'external_adapter');
  assert.equal(route.host.id, 'codex');
  assert.equal(route.host.model, null);
  assert.equal(JSON.stringify(inputs), before);
});

test('S1/S3: Codex host excludes a provider no admitted transport reaches without mutating the shared approved team', () => {
  const before = JSON.stringify(goInputs);
  const route = resolveProjectRoute({ ...goInputs, activeHost: 'codex' });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'codex');
  assert.equal(route.host.id, 'codex');
  assert.equal(JSON.stringify(goInputs), before);
});

test('S2/S3: no compatible or entitled model waits rather than crossing the host boundary', () => {
  // The seat (Go) carries evidence, so only the host boundary refuses it; the Codex row keeps no evidence, as the fixture always had it, so no other model qualifies
  // to be routed instead (03B: an approved seat is not a qualified model).
  const { gpqa, hle, intelligenceIndex, codingIndex, ...unmeasuredCodex } = codex;
  for (const extra of [{ pool: [go] }, { modelEntitlement: { codex: { 'gpt-a': { status: 'denied' } } } },
    { eligibility: { 'opencode-go': { ok: true }, codex: { ok: false, reason: 'no quota' } } }]) {
    const route = resolveProjectRoute({ ...goInputs, models: [go, unmeasuredCodex], ...extra, activeHost: 'codex' });
    assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
    assert.equal(route.provider, null);
    assert.equal(route.suggestedAlternative, null);
  }
});

test('S1/S2: Claude bridges and host-neutral routes retain prior behavior', () => {
  const original = resolveProjectRoute(inputs);
  assert.equal(original.provider, 'claude');
  const hostRoute = resolveProjectRoute({ ...inputs, activeHost: 'claude-code' });
  assert.equal(hostRoute.provider, original.provider);
  assert.equal(hostRoute.model.modelId, original.model.modelId);
  const bridge = resolveProjectRoute({ ...inputs, pool: [codex], activeHost: 'claude-code' });
  assert.equal(bridge.provider, 'codex');
});

test('S1: OpenCode retains existing eligibility gates, not installed-provider assumptions', () => {
  const native = { adapterId: 'opencode-go', modelId: 'glm-a', accessMode: 'automatic', utility: 1, ...EVIDENCE.qualified };
  const world = { ...inputs, pool: [...inputs.pool, native], models: [...inputs.models, native],
    teamProviders: ['claude', 'codex', 'opencode-go'],
    eligibility: { ...inputs.eligibility, 'opencode-go': { ok: true } },
    providerCapacity: { ...inputs.providerCapacity, 'opencode-go': { quotaRemainingPercent: 80 } } };
  const route = resolveProjectRoute({ ...world, activeHost: 'opencode' });
  assert.equal(route.host.id, 'opencode');
  assert.equal(route.provider, 'opencode-go');
  const blocked = resolveProjectRoute({ ...world, activeHost: 'opencode',
    eligibility: { ...world.eligibility, 'opencode-go': { ok: false } } });
  assert.equal(blocked.decision, 'WAIT_FOR_PROJECT_TEAM');
});

test('S1/S3: cached CLI honors explicit and runtime Codex host identity without writes', async t => {
  const f = await fixture(t);
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: claude }] });
  await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder', '--host', 'codex');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.provider, 'claude');
  assert.equal(route.transport.kind, 'external_adapter');
  assert.equal(route.host.id, 'codex');
  assert.deepEqual(await tree(f.home), before);
  const claudeForced = f.cli('--role', 'Builder', '--host', 'codex', '--provider', 'claude');
  assert.equal(claudeForced.status, 0, claudeForced.stderr);
  assert.equal(JSON.parse(claudeForced.stdout).provider, 'claude');
  const forced = f.cli('--role', 'Builder', '--host', 'codex', '--provider', 'opencode-go');
  assert.notEqual(forced.status, 0);
  assert.equal(JSON.parse(forced.stdout).code, 'host_provider_unavailable');
  assert.deepEqual(await tree(f.home), before);
});

test('S2/S3: public Codex route never keeps an exhausted native model: it takes the eligible Claude alternative, or waits when none has quota', async t => {
  const f = await fixture(t);
  f.inputs.providerCapacity.codex.quotaRemainingPercent = 0;
  await cacheScored(f);
  const before = await tree(f.home);
  const result = f.cli('--role', 'Builder', '--host', 'codex');
  assert.equal(result.status, 0, result.stderr);
  const route = JSON.parse(result.stdout);
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.equal(route.transport.kind, 'external_adapter');
  assert.deepEqual(await tree(f.home), before);
  f.inputs.providerCapacity.claude.quotaRemainingPercent = 0;
  await cacheScored(f);
  const none = JSON.parse(f.cli('--role', 'Builder', '--host', 'codex').stdout);
  assert.equal(none.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(none.provider, null);
  assert.equal(none.model, null);
});

test('S1/S3: explicit role-sync host and all override ambiguous inherited runtime markers', async t => {
  const f = await fixture(t);
  await f.cache();
  const before = await tree(f.home);
  for (const host of ['codex', 'all']) {
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'roles', 'sync', '--host', host, '--cwd', f.cwd, '--json'], {
      env: { ...process.env, HARNESS_HOME: f.home, CLAUDECODE: '1', CODEX_THREAD_ID: 'nested-session' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout);
    const doc = JSON.parse(result.stdout);
    assert.equal(doc.applied, false);
    assert.equal(host === 'codex' ? doc.hosts.every(row => row.host === 'codex') : doc.hosts.length > 1, true);
  }
  assert.deepEqual(await tree(f.home), before);
});

test('S1/S3: host-incompatible stale assignments are not presented as executable picks', async t => {
  const f = await fixture(t);
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: go }] });
  const before = await readFile(f.path.replace('routing-input-cache.json', 'project-strategy.json'), 'utf8');
  const route = await readTeamRoute({ role: 'Builder', cwd: f.cwd, homeDir: f.home, activeHost: 'codex' });
  assert.equal(route.decision, 'STALE');
  assert.equal(route.model, null);
  assert.equal(route.provider, null);
  assert.equal(route.transport, null);
  assert.equal(await readFile(f.path.replace('routing-input-cache.json', 'project-strategy.json'), 'utf8'), before);
  // A stale Claude seat stays the approved stand-in from Codex: its transport is the governed external adapter.
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: claude }] });
  const claudeStale = await readTeamRoute({ role: 'Builder', cwd: f.cwd, homeDir: f.home, activeHost: 'codex' });
  assert.equal(claudeStale.decision, 'STALE');
  assert.equal(claudeStale.provider, 'claude');
  assert.equal(claudeStale.transport.kind, 'external_adapter');
});

test('S3: team show projects the active host without changing approved assignments', async t => {
  const f = await fixture(t);
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: claude }] });
  await cacheScored(f);
  const before = await tree(f.home);
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'show', '--host', 'codex', '--cwd', f.cwd, '--json'], {
    env: { ...process.env, HARNESS_HOME: f.home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.host.id, 'codex');
  // Stage 02 S5: the approved Claude seat is runnable from Codex through the governed external adapter.
  assert.equal(doc.team.find(row => row.role === 'Builder').provider, 'claude');
  assert.deepEqual(await tree(f.home), before);
});

test('S1: identity uses explicit bindings or session evidence, never configured directories/models', () => {
  assert.equal(resolveActiveHost({ env: { CODEX_THREAD_ID: 'session' } }).id, 'codex');
  assert.equal(resolveActiveHost({ env: { CLAUDECODE: '1' } }).id, 'claude-code');
  assert.equal(resolveActiveHost({ env: { KAIRO_HOST: 'opencode', CODEX_THREAD_ID: 'parent' } }).id, 'opencode');
  assert.equal(resolveActiveHost({ host: 'claude-code', env: { KAIRO_HOST: 'codex' } }).id, 'claude-code');
  assert.equal(resolveActiveHost({ env: { HOME: '/has-all-clis', MODEL: 'sol' } }).id, null);
  assert.throws(() => resolveActiveHost({ env: { CLAUDECODE: '1', CODEX_THREAD_ID: 'parent' } }), { code: 'ambiguous_host' });
  assert.equal(resolveActiveHost({ env: {} }).model, null);
  assert.throws(() => resolveActiveHost({ host: 'invalid' }), { code: 'unsupported_host' });
});

test('S1/S3: runtime Codex marker and MCP server binding constrain cached routes', async t => {
  const f = await fixture(t);
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: claude }] });
  await cacheScored(f);
  const env = { ...process.env, HARNESS_HOME: f.home, CODEX_THREAD_ID: 'session', CLAUDECODE: '', KAIRO_HOST: '' };
  delete env.KAIRO_HOST;
  const cli = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', 'Builder', '--cwd', f.cwd, '--json'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const routed = JSON.parse(cli.stdout);
  assert.equal(routed.provider, 'claude');
  assert.equal(routed.transport.kind, 'external_adapter');
  assert.equal(routed.host.source, 'runtime');
  const handlers = createToolHandlers({ homeDir: f.home, cwd: f.cwd, cwdExplicit: true, env: { KAIRO_HOST: 'codex' } });
  const mcp = await handlers.kairo_team_route({ role: 'Builder' });
  assert.equal(mcp.structuredContent.provider, 'claude');
  assert.equal(mcp.structuredContent.transport.kind, 'external_adapter');
  assert.equal(mcp.structuredContent.host.id, 'codex');
});

test('S3: MCP previews carry server-owned host context, not caller-supplied identity', async () => {
  let received;
  const handlers = createConversationDelegateHandlers({ binding: { writable: true, cwd: '/project' },
    activeHost: resolveActiveHost({ host: 'codex' }),
    getService: () => ({ planExecution: async args => { received = args; return { decision: 'WAIT_FOR_PROJECT_TEAM' }; } }),
    mcpResult: result => result });
  await handlers.kairo_plan_execution({ taskId: 'task', role: 'Builder', activeHost: 'claude-code' });
  assert.equal(received.activeHost.id, 'codex');
});

test('S3: role generation asks for picks constrained to its target host', async () => {
  const calls = [];
  const result = await collectRolePicks({ catalog: { registry: { Builder: {} } }, projectRoot: '/project', homeDir: '/home', host: 'codex',
    readRoute: async args => { calls.push(args); return { decision: 'ROUTED', provider: 'codex', model: codex }; } });
  assert.equal(calls[0].activeHost, 'codex');
  assert.equal(result.picks.Builder.adapterId, 'codex');
});

test('S3: effective team view in Codex presents a Claude assignment as runnable only through the governed external adapter', async t => {
  const f = await fixture(t);
  const shared = { ...f.strategy, projectTeam: [{ role: 'Builder', model: claude }] };
  await writeProjectStrategy(f.home, f.cwd, shared);
  await cacheScored(f);
  const service = createConversationService({ homeDir: f.home, activeHost: 'codex',
    inspectExecutionAdapters: () => ['claude', 'codex'].map(id => ({ id, available: true, launchable: true })) });
  service.snapshot = async () => ({ projectRoot: f.cwd, projectStrategy: shared, modelIntelligence: {
    eligibility: f.inputs.eligibility, providerCapacity: f.inputs.providerCapacity
  }, timeline: [] });
  const before = await tree(f.home);
  const team = await service.readTeam({ cwd: f.cwd });
  assert.equal(team.host.id, 'codex');
  assert.equal(team.roles.find(row => row.role === 'Builder').provider, 'claude');
  assert.deepEqual(await tree(f.home), before);
});

test('S3: generated instructions bind each supported host without inventing tools', () => {
  for (const id of ['claude-code', 'codex', 'opencode']) {
    // Billing (L8): the Claude Code renderer writes only an included Claude model.
    const pick = { adapterId: id === 'claude-code' ? 'claude' : 'codex', model: id === 'claude-code' ? 'claude-sonnet-5-5' : 'model-a' };
    const file = getHost(id).renderRoleFile({ id: 'Builder' }, pick);
    assert.match(file.content, new RegExp(`team route --host ${id}`));
    assert.match(file.content, /orchestrator remains the current session model/);
  }
});

test('S1/S3: OpenCode role sync installs a scoped host binding and retires only owned files', async t => {
  const f = await fixture(t);
  const args = { host: 'opencode', projectRoot: f.cwd, catalog: { registry: {} }, picks: {}, yes: true };
  await applyRoleFiles(args);
  const path = `${f.cwd}/.opencode/plugins/kairo-host.js`;
  const text = await readFile(path, 'utf8');
  // S17 adds ctx.tool.hook("execute.before") alongside the existing shell binding.
  // OpenCode supplies the plugin package and both hook APIs.
  assert.match(text, /^import \{ Plugin \} from "@opencode\/plugin";$/m);
  const source = text.replace(/^import \{ Plugin \} from "@opencode\/plugin";$/m, 'const Plugin = { define: definition => definition };');
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
  assert.equal(plugin.id, 'kairo.host');
  const hooks = {};
  await plugin.setup({
    shell: { hook: async (name, fn) => { hooks[name] = fn; } },
    tool: { hook: async (name, fn) => { hooks[name] = fn; } }
  });
  assert.equal(typeof hooks['execute.before'], 'function');
  const output = { env: { UNRELATED: 'preserved' } };
  await hooks['create.before'](output);
  assert.deepEqual(output.env, { UNRELATED: 'preserved', KAIRO_HOST: 'opencode' });
  assert.equal(resolveActiveHost({ env: { ...output.env, CODEX_THREAD_ID: 'parent' } }).id, 'opencode');
  await retireRoleFiles({ host: 'opencode', projectRoot: f.cwd, yes: true });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await mkdir(`${f.cwd}/.opencode/plugins`, { recursive: true });
  await writeFile(path, '// foreign plugin');
  await applyRoleFiles(args);
  await retireRoleFiles({ host: 'opencode', projectRoot: f.cwd, yes: true });
  assert.equal(await readFile(path, 'utf8'), '// foreign plugin');
});
