// L2 U3 (T3, S1/S4): selective responsibility registration. The responsibility registry (which roles are responsibilities, their canonical and
// legacy agent names, which ones a project has active) is separate from the transport registry (kairo-codex, kairo-claude, ...: execution
// wrappers, never roles). The kit registers only the responsibilities that are needed, `team roles sync` only the active ones, and the team tree
// reads each responsibility's launch state from the registry. Owner decision 2026-12-09: kairo-technical-lead and kairo-test-repro-runner are
// canonical; kairo-architect and kairo-test-runner are legacy aliases that the kit no longer ships.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProjectRoleCatalog, resolveAgentRole, roleAgentName } from '../src/global/intelligence/role-catalog.js';
import { TRANSPORT_PROVIDERS, transportAgentName, isTransportAgentName } from '../src/global/hosts/transport-agents.js';
import { KIT_AGENTS, KIT_PARITY, planClaudeKit, applyClaudeKit, renderClaudeMdSection } from '../src/global/hosts/claude-kit.js';
import { planRoleFiles, applyRoleFiles, runTeamRolesCli } from '../src/global/hosts/index.js';
import { composeDefaultPreset, formatDefaultPreset } from '../src/global/team/default-preset.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';

const registry = () => import('../src/global/intelligence/responsibility-registry.js');
const launchModule = () => import('../src/global/team/responsibility-launch.js');
const PICK = { adapterId: 'claude', model: 'claude-haiku-1-1', source: 'route' };
const BASELINE_AGENTS = ['kairo-builder', 'kairo-deliverer', 'kairo-explorer', 'kairo-reviewer', 'kairo-technical-lead', 'kairo-test-repro-runner'];

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l2-u3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const userRoles = async (cwd, roles) => {
  await mkdir(join(cwd, '.kairo'), { recursive: true });
  await writeFile(join(cwd, '.kairo', 'roles.json'), JSON.stringify({ roles }));
};
const kitAgentNames = plan => plan.files.filter(file => file.kind === 'agent').map(file => file.name).sort();
const NO_WRAPPERS = { PATH: '' };

// ---------- rule 1: the responsibility registry is separate from the transport registry ----------

test('transport names never appear as responsibilities, and a responsibility never resolves to a transport', async t => {
  const { listResponsibilities, responsibilityOfAgent } = await registry();
  const cwd = await scratch(t);
  // A user role whose derived name would be a transport wrapper name is not a responsibility.
  await userRoles(cwd, [{ id: 'Claude', description: 'Collides with the kairo-claude transport.', capabilities: ['coding'] }, { id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  const list = listResponsibilities(catalog);
  assert.ok(list.length >= 10, 'the built-in responsibilities are listed');
  for (const entry of list) {
    for (const name of [entry.agent, ...entry.legacyAgents]) assert.equal(isTransportAgentName(name), false, `${entry.role}: ${name}`);
    assert.equal(entry.agent, roleAgentName(entry.role), 'the canonical name is the one derivation');
  }
  assert.equal(list.some(entry => entry.role === 'Claude'), false, 'the transport-named role is no responsibility');
  assert.ok(list.some(entry => entry.role === 'Data Wrangler'), 'a user role is a responsibility');
  for (const provider of TRANSPORT_PROVIDERS) assert.equal(responsibilityOfAgent(catalog, transportAgentName(provider)), null, provider);
  const listed = new Set(list.flatMap(entry => [entry.agent, ...entry.legacyAgents]));
  for (const provider of TRANSPORT_PROVIDERS) assert.equal(listed.has(transportAgentName(provider)), false, provider);
});

test('gentle-ai protocol actors and legacy role ids are no responsibilities', async () => {
  const { listResponsibilities, responsibilityOfAgent } = await registry();
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  const roles = listResponsibilities(catalog).map(entry => entry.role);
  for (const role of ['odd-worker', 'review-risk', 'jd-judge-a', 'Architect', 'Test Runner', 'Debugger (fix)', 'Planner']) assert.equal(roles.includes(role), false, role);
  for (const role of ['Technical Lead', 'Test Repro Runner', 'Explorer', 'Builder', 'Reviewer', 'Deliverer', 'Quality Lead', 'Researcher']) assert.equal(roles.includes(role), true, role);
  assert.equal(responsibilityOfAgent(catalog, 'odd-worker'), null);
  assert.equal(responsibilityOfAgent(catalog, 'general-purpose'), null);
});

// ---------- rule 2: legacy aliases resolve and are no longer shipped (owner decision, answer "Derived names (Recommended)") ----------

test('kairo-architect and kairo-test-runner resolve as legacy aliases of the derived canonical responsibilities', async () => {
  const { listResponsibilities, responsibilityOfAgent } = await registry();
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  assert.equal(roleAgentName('Technical Lead'), 'kairo-technical-lead');
  assert.equal(roleAgentName('Test Repro Runner'), 'kairo-test-repro-runner');
  for (const [name, role] of [['kairo-technical-lead', 'Technical Lead'], ['kairo-test-repro-runner', 'Test Repro Runner'], ['kairo-architect', 'Technical Lead'], ['kairo-test-runner', 'Test Repro Runner']]) {
    assert.equal(responsibilityOfAgent(catalog, name), role, name);
    assert.equal(resolveAgentRole(catalog, name), role, `hook resolution ${name}`);
  }
  const byRole = new Map(listResponsibilities(catalog).map(entry => [entry.role, entry]));
  assert.ok(byRole.get('Technical Lead').legacyAgents.includes('kairo-architect'));
  assert.ok(byRole.get('Test Repro Runner').legacyAgents.includes('kairo-test-runner'));
  assert.equal(byRole.get('Technical Lead').agent, 'kairo-technical-lead');
});

test('the kit stops shipping kairo-architect and kairo-test-runner; the managed CLAUDE.md block and KIT_PARITY name the canonical agents', async t => {
  const home = await scratch(t);
  assert.equal(KIT_AGENTS.some(agent => ['kairo-architect', 'kairo-test-runner'].includes(agent.name)), false);
  assert.ok(KIT_AGENTS.some(agent => agent.name === 'kairo-technical-lead' && agent.role === 'Technical Lead'));
  assert.ok(KIT_AGENTS.some(agent => agent.name === 'kairo-test-repro-runner' && agent.role === 'Test Repro Runner'));
  // Every renderable agent, even with every responsibility active, excludes the two legacy files.
  const { listResponsibilities } = await registry();
  const all = listResponsibilities(loadProjectRoleCatalog({ projectRoot: null })).map(entry => entry.role);
  const plan = await planClaudeKit({ homeDir: home, env: NO_WRAPPERS, activeRoles: all });
  assert.equal(kitAgentNames(plan).some(name => ['kairo-architect', 'kairo-test-runner'].includes(name)), false);
  const section = renderClaudeMdSection();
  assert.match(section, /kairo-technical-lead/);
  assert.match(section, /kairo-test-repro-runner/);
  assert.doesNotMatch(section, /kairo-architect|kairo-test-runner/);
  const parity = Object.fromEntries(KIT_PARITY.map(row => [row.handBuilt, row.kairo]));
  assert.equal(parity['team-test-runner'], 'kairo-test-repro-runner');
  assert.equal(parity['team-plan-critic-codex'], 'kairo-technical-lead');
});

// ---------- rule 3: selective registration ----------

test('active responsibilities: exactly the approved project team (custom roles included), never legacy ids, gentle-ai actors or a transport-named role', async t => {
  const { activeResponsibilities } = await registry();
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }, { id: 'Claude', description: 'Transport name.', capabilities: ['coding'] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  assert.deepEqual(activeResponsibilities({ catalog, projectTeam: null }), [], 'no approved team: no custom role is active either');
  const team = [{ role: 'Explorer' }, { role: 'Quality Lead' }, { role: 'Data Wrangler' }, { role: 'Architect' }, { role: 'odd-worker' }, { role: 'Unknown Role' }];
  assert.deepEqual(activeResponsibilities({ catalog, projectTeam: team }).sort(), ['Data Wrangler', 'Explorer', 'Quality Lead']);
  assert.deepEqual(activeResponsibilities({ catalog: loadProjectRoleCatalog({ projectRoot: null }), projectTeam: [] }), []);
});

test('the kit plan registers only the baseline responsibilities plus the active ones (preview), not every role', async t => {
  const home = await scratch(t);
  const blanket = await planClaudeKit({ homeDir: home, env: NO_WRAPPERS });
  assert.deepEqual(kitAgentNames(blanket), BASELINE_AGENTS, 'no active responsibility named: the baseline only');
  assert.equal(blanket.files.filter(file => file.kind === 'agent').length, 6);
  const active = await planClaudeKit({ homeDir: home, env: NO_WRAPPERS, activeRoles: ['Quality Lead', 'Explorer', 'Architect', 'odd-worker', 'Claude'] });
  assert.deepEqual(kitAgentNames(active), [...BASELINE_AGENTS, 'kairo-quality-lead'].sort());
  assert.equal(active.files.some(file => file.name === 'kairo-documenter'), false);
  assert.equal(active.applied, false);
  assert.deepEqual(await readdir(home), [], 'a preview writes nothing');
});

test('the kit writes only the registered agents with --yes (scratch HOME) and registers the active ones on demand', async t => {
  const home = await scratch(t);
  const result = await applyClaudeKit({ homeDir: home, env: NO_WRAPPERS, yes: true, activeRoles: ['Quality Lead'] });
  assert.equal(result.applied, true);
  const written = (await readdir(join(home, '.claude', 'agents'))).sort();
  assert.deepEqual(written, [...BASELINE_AGENTS, 'kairo-quality-lead'].sort().map(name => `${name}.md`));
  assert.match(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8'), /kairo-technical-lead/);
});

test('team roles sync writes and registers only active responsibilities when the project team is known (preview and apply)', async t => {
  const { activeResponsibilities } = await registry();
  const cwd = await scratch(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  const picks = { Explorer: PICK, Documenter: PICK, 'Backend Builder': PICK };
  const activeRoles = activeResponsibilities({ catalog, projectTeam: [{ role: 'Explorer' }] });
  const preview = await planRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog, picks, env: {}, activeRoles });
  assert.equal(preview.roles.find(entry => entry.role === 'Explorer').action, 'create');
  for (const role of ['Documenter', 'Backend Builder']) {
    const row = preview.roles.find(entry => entry.role === role);
    assert.equal(row.action, 'inactive', role);
    assert.match(row.reason, /not an active responsibility/);
    assert.equal('path' in row && row.path != null, false, `${role} has no file path`);
  }
  assert.deepEqual(preview.registrations.map(entry => entry.role), ['Explorer']);
  assert.deepEqual(await readdir(cwd), [], 'a preview writes nothing');
  await applyRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog, picks, env: {}, activeRoles, yes: true });
  assert.deepEqual(await readdir(join(cwd, '.claude', 'agents')), ['kairo-explorer.md']);
  const registered = JSON.parse(await readFile(join(cwd, '.kairo', 'roles.json'), 'utf8')).roles;
  assert.deepEqual(registered.map(entry => entry.id), ['Explorer']);
});

test('kairo team roles sync derives the active responsibilities from the approved project strategy', async t => {
  const home = await scratch(t);
  const projectRoot = join(home, 'project');
  await mkdir(projectRoot);
  await writeProjectStrategy(home, projectRoot, { status: 'active', approvedAt: '2026-12-09T10:00:00Z', profileFingerprint: 'fp', projectTeam: [{ role: 'Explorer' }, { role: 'Technical Lead' }] });
  const deps = { homeDir: home, env: {}, resolveRoot: async () => projectRoot, readRoute: async () => ({ decision: 'ROUTED', provider: 'claude', model: { modelId: 'claude-haiku-1-1' } }), log: () => {} };
  const preview = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code' }, deps);
  const byRole = new Map(preview.hosts[0].roles.map(entry => [entry.role, entry.action]));
  assert.equal(byRole.get('Explorer'), 'create');
  assert.equal(byRole.get('Technical Lead'), 'create');
  for (const role of ['Builder', 'Documenter', 'Backend Builder', 'Quality Lead']) assert.equal(byRole.get(role), 'inactive', role);
  assert.deepEqual(await readdir(projectRoot), [], 'a preview writes nothing');
  await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', yes: true }, deps);
  assert.deepEqual((await readdir(join(projectRoot, '.claude', 'agents'))).sort(), ['kairo-explorer.md', 'kairo-technical-lead.md']);
});

// ---------- rule 4: the team tree reads each responsibility's launch state from the registry ----------

test('launch state per responsibility: launchable through an installed accepted-name agent, registered but not installed, unregistered, or unknown', async t => {
  const { responsibilityLaunchState } = await launchModule();
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Explorer', agents: [{ name: 'kairo-explorer', adapterId: 'claude' }] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  const state = (role, known, from = catalog) => responsibilityLaunchState({ role, catalog: from, known: new Set(known) });
  const installed = state('Technical Lead', ['kairo-technical-lead']);
  assert.deepEqual({ agent: installed.agent, state: installed.state, launchable: installed.launchable, launchAgent: installed.launchAgent, reason: installed.reason },
    { agent: 'kairo-technical-lead', state: 'launchable', launchable: true, launchAgent: 'kairo-technical-lead', reason: null });
  const legacy = state('Technical Lead', ['kairo-architect']);
  assert.equal(legacy.state, 'launchable', 'a legacy alias that is still installed keeps the responsibility launchable');
  assert.equal(legacy.launchAgent, 'kairo-architect');
  assert.equal(legacy.agent, 'kairo-technical-lead', 'the canonical name stays the row name');
  const missing = state('Technical Lead', ['kairo-explorer']);
  assert.equal(missing.state, 'unregistered');
  assert.equal(missing.launchable, false);
  assert.match(missing.reason, /no native agent is registered for 'kairo-technical-lead'/);
  assert.match(missing.reason, /kairo team roles sync/);
  const registered = state('Explorer', [], loadProjectRoleCatalog({ projectRoot: cwd }));
  assert.equal(registered.state, 'registered');
  assert.equal(registered.launchable, false);
  assert.match(registered.reason, /no installed agent runs it/);
  const transport = state('Technical Lead', ['kairo-codex', 'kairo-claude']);
  assert.equal(transport.launchable, false, 'a transport wrapper launches no responsibility');
  const unknown = state('Astronomer', ['kairo-astronomer']);
  assert.equal(unknown.state, 'not-a-responsibility');
  assert.equal(unknown.launchable, false);
});

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const row = (role, userAgents) => {
  const slot = (providerId, modelId) => ({ providerId, quota: { source: 's', observedAt: new Date(NOW).toISOString(), ageSeconds: 0, validity: 'fresh', available: true, windows: [] },
    access: { source: 's', identityChecked: false, models: [{ modelId, status: 'allowed', evidence: 'catalog', source: 's', observedAt: new Date(NOW).toISOString(), ageSeconds: 0, validity: 'fresh', available: true, reason: null }] } });
  const preflight = { schema: 'kairo.team-preflight/v1', mode: 'local', observedAt: new Date(NOW).toISOString(), evidenceScope: 'account', errors: [],
    providers: [slot('claude', 'claude-haiku-8-1'), slot('codex', 'gpt-c1')], catalog: { claude: {} } };
  const aa = (slug, score) => ({ slug, name: slug, creator: null, intelligenceIndex: score, codingIndex: score + 30, mathIndex: score, agenticIndex: score, gpqa: 1, hle: 1, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
  const result = composeDefaultPreset({ preflight, aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 55)], userAgents });
  return { row: result.launchability.find(entry => entry.role === role), text: formatDefaultPreset(result) };
};

test('the team tree rows carry the registry launch state and keep their previous fields and text', async () => {
  const known = new Set(['kairo-test-runner']);
  const legacy = row('Test Repro Runner', known);
  assert.equal(legacy.row.state, 'launchable');
  assert.equal(legacy.row.launchable, true);
  assert.equal(legacy.row.launchAgent, 'kairo-test-runner', 'the legacy alias still launches the responsibility');
  assert.equal(legacy.row.agent, 'kairo-test-repro-runner');
  assert.match(legacy.text, /Test Repro Runner: kairo-test-repro-runner: launchable \(through kairo-test-runner\)/);
  const absent = row('Technical Lead', new Set());
  assert.equal(absent.row.state, 'unregistered');
  assert.equal(absent.row.launchable, false);
  assert.equal(absent.row.launchAgent, null);
  for (const key of ['role', 'agent', 'launchable', 'launchAgent', 'reason', 'launch']) assert.ok(key in absent.row, key);
  assert.match(absent.text, /Technical Lead: kairo-technical-lead: unlaunchable: /);
});

// ---------- previous behavior ----------

test('previous behavior: without activeRoles roles sync writes a file for every role with a pick, legacy roles included', async t => {
  const cwd = await scratch(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  const preview = await planRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog, picks: { Explorer: PICK, Documenter: PICK, 'Backend Builder': PICK }, env: {} });
  for (const role of ['Explorer', 'Documenter', 'Backend Builder']) assert.equal(preview.roles.find(entry => entry.role === role).action, 'create', role);
  assert.ok(preview.roles.some(entry => entry.action === 'no-route'), 'roles without a pick stay no-route');
  assert.equal(preview.roles.some(entry => entry.action === 'inactive'), false);
  assert.deepEqual(preview.registrations.map(entry => entry.role).sort(), ['Backend Builder', 'Documenter', 'Explorer']);
});

test('kairo team roles sync with no approved project team gates to the baseline, never every role', async t => {
  const home = await scratch(t);
  const projectRoot = join(home, 'project');
  await mkdir(projectRoot);
  const deps = { homeDir: home, env: {}, resolveRoot: async () => projectRoot, readRoute: async () => ({ decision: 'ROUTED', provider: 'claude', model: { modelId: 'claude-haiku-1-1' } }), log: () => {} };
  const preview = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code' }, deps);
  const actions = new Set(preview.hosts[0].roles.map(entry => entry.action));
  assert.equal(preview.hosts[0].roles.find(entry => entry.role === 'Documenter').action, 'inactive', 'a non-baseline role gets no file');
  assert.equal(preview.hosts[0].roles.find(entry => entry.role === 'Explorer').action, 'create', 'the baseline is still planned');
});

test('previous behavior: the kit with every responsibility active still plans every responsibility agent, byte for byte as rendered', async t => {
  const { listResponsibilities } = await registry();
  const home = await scratch(t);
  const all = listResponsibilities(loadProjectRoleCatalog({ projectRoot: null })).map(entry => entry.role);
  const plan = await planClaudeKit({ homeDir: home, env: NO_WRAPPERS, activeRoles: all });
  const planned = new Map(plan.files.filter(file => file.kind === 'agent').map(file => [file.name, file.content]));
  assert.deepEqual([...planned.keys()].sort(), KIT_AGENTS.filter(agent => all.includes(agent.role)).map(agent => agent.name).sort());
  for (const name of ['kairo-builder', 'kairo-explorer', 'kairo-reviewer', 'kairo-deliverer', 'kairo-quality-lead', 'kairo-researcher']) assert.ok(planned.has(name), name);
  assert.ok(plan.files.some(file => file.kind === 'command' && file.name === 'kairo-continue'), 'the /kairo-continue command is still planned');
  assert.equal(plan.claudeMd.action, 'create');
});
