// L2 U2 (T2, S1/S8, spec #15923 S2 and S4): one role-agent name derivation shared by the kit, `team roles sync`, the hook launch
// evaluation, discovery and the team tree. The canonical name is `kairo-<role slug>`; the legacy names (generated no-prefix name,
// team-* aliases) keep resolving, and a transport wrapper (kairo-claude, kairo-codex, ...) is never a role.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  roleAgentName, legacyGeneratedAgentName, agentNameToRole, resolveAgentRole, loadProjectRoleCatalog, WORK_ROLE_ALIASES
} from '../src/global/intelligence/role-catalog.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { TRANSPORT_PROVIDERS, transportAgentName, isTransportAgentName } from '../src/global/hosts/transport-agents.js';
import { WRAPPER_PROVIDERS } from '../src/global/hosts/claude-code.js';
import { KIT_AGENTS, KIT_PARITY, planClaudeKit } from '../src/global/hosts/claude-kit.js';
import { planRoleFiles, applyRoleFiles } from '../src/global/hosts/index.js';
import { evaluateAgentLaunch, resolveRoleLaunch } from '../src/global/team/claude-hooks.js';
import { composeDefaultPreset } from '../src/global/team/default-preset.js';
import { mapSeatsToNativeAgents } from '../src/global/team/native-agent-map.js';

const PICK = { adapterId: 'claude', model: 'claude-haiku-1-1', source: 'route' };

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l2-u2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const userRoles = async (cwd, roles) => {
  await mkdir(join(cwd, '.kairo'), { recursive: true });
  await writeFile(join(cwd, '.kairo', 'roles.json'), JSON.stringify({ roles }));
};
const syncPlan = (cwd, picks) => planRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog: loadProjectRoleCatalog({ projectRoot: cwd }), picks, env: {} });

// ---------- rule 1: one derivation ----------

test('roleAgentName is the one derivation: kairo- plus the kebab-case role, null when nothing usable is left', () => {
  assert.equal(roleAgentName('Explorer'), 'kairo-explorer');
  assert.equal(roleAgentName('Backend Builder'), 'kairo-backend-builder');
  assert.equal(roleAgentName(' ODD Verify '), 'kairo-odd-verify');
  assert.equal(roleAgentName(''), null);
  assert.equal(roleAgentName('---'), null);
  assert.equal(roleAgentName(undefined), null);
  assert.equal(legacyGeneratedAgentName('Explorer'), 'explorer');
  assert.equal(legacyGeneratedAgentName(''), null);
});

test('kit, roles sync and the hook launch evaluation name the same role with the same agent', async t => {
  const cwd = await scratch(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  const plan = await syncPlan(cwd, { Explorer: PICK, Builder: PICK, 'Backend Builder': PICK });
  for (const role of ['Explorer', 'Builder', 'Backend Builder']) {
    const name = roleAgentName(role);
    assert.equal(KIT_AGENTS.find(agent => agent.role === role)?.name, name, `kit: ${role}`);
    const row = plan.roles.find(entry => entry.role === role);
    assert.equal(row.path, join(cwd, '.claude', 'agents', `${name}.md`), `sync path: ${role}`);
    assert.equal(row.action, 'create', role);
    assert.ok(plan.registrations.some(entry => entry.role === role && entry.name === name), `sync registration: ${role}`);
    assert.equal(resolveAgentRole(catalog, name), role, `hook resolution: ${role}`);
  }
});

test('apply registers the canonical name in .kairo/roles.json, and the launch evaluation accepts it', async t => {
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  await applyRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog: loadProjectRoleCatalog({ projectRoot: cwd }), picks: { 'Data Wrangler': PICK }, env: {}, yes: true });
  assert.equal(roleAgentName('Data Wrangler'), 'kairo-data-wrangler');
  assert.match(await readFile(join(cwd, '.claude', 'agents', 'kairo-data-wrangler.md'), 'utf8'), /kairo-role: v1 host=claude-code role=kairo-data-wrangler/);
  const roles = JSON.parse(await readFile(join(cwd, '.kairo', 'roles.json'), 'utf8')).roles;
  assert.deepEqual(roles.find(role => role.id === 'Data Wrangler').agents, [{ name: 'kairo-data-wrangler', adapterId: 'claude' }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  assert.equal(resolveAgentRole(catalog, 'kairo-data-wrangler'), 'Data Wrangler');
  assert.equal(evaluateAgentLaunch('kairo-data-wrangler', catalog).allowed, true);
});

test('the team tree seat strict agent is the same derivation (no separate prefix logic)', () => {
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  const [seat] = mapSeatsToNativeAgents({ seats: [{ role: 'Explorer', provider: 'claude', modelId: 'claude-haiku-5-5' }], roleCatalog: catalog, installedAgents: new Map(), userAgents: new Set(['kairo-explorer']) });
  assert.equal(seat.agent, roleAgentName('Explorer'));
  assert.equal(seat.launchable, true);
});

// ---------- rule 2: legacy names still resolve ----------

test('legacy names resolve to the role: kairo-<role>, team-* aliases and a registered generated no-prefix name', async t => {
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Explorer', agents: [{ name: 'explorer', adapterId: 'claude' }] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  for (const [name, role] of [['kairo-explorer', 'Explorer'], ['team-explorer', 'Explorer'], ['explorer', 'Explorer'], ['Explorer', 'Explorer'],
    ['team-builder', 'Builder'], ['team-builder-codex', 'Builder'], ['team-test-runner', 'Test Repro Runner'], ['kairo-tester', 'Test Repro Runner']]) {
    assert.equal(resolveAgentRole(catalog, name), role, name);
    assert.equal(agentNameToRole(catalog).byAgent.get(name), role, `byAgent ${name}`);
  }
  for (const alias of Object.keys(WORK_ROLE_ALIASES)) assert.equal(resolveAgentRole(catalog, alias), WORK_ROLE_ALIASES[alias], alias);
  // The kit's earlier derived names (installed kits carry them) keep resolving to the same role as the canonical names.
  for (const [name, role] of [['kairo-technical-lead', 'Technical Lead'], ['kairo-test-repro-runner', 'Test Repro Runner'], ['kairo-architect', 'Technical Lead'], ['kairo-test-runner', 'Test Repro Runner']]) assert.equal(resolveAgentRole(catalog, name), role, name);
  // The no-prefix generated name is never recognized unconditionally: only a sync registration earns it.
  assert.equal(resolveAgentRole(loadProjectRoleCatalog({ projectRoot: null }), 'explorer'), null);
});

test('legacy registered files keep working: roles retire still removes the registration of a legacy no-prefix name', async t => {
  const cwd = await scratch(t);
  await mkdir(join(cwd, '.claude', 'agents'), { recursive: true });
  await userRoles(cwd, [{ id: 'Explorer', agents: [{ name: 'explorer', adapterId: 'claude' }] }]);
  await writeFile(join(cwd, '.claude', 'agents', 'explorer.md'), '---\nname: explorer\n---\n<!-- kairo-role: v1 host=claude-code role=explorer -->\n');
  const { retireRoleFiles } = await import('../src/global/hosts/index.js');
  const result = await retireRoleFiles({ host: 'claude-code', projectRoot: cwd, yes: true });
  assert.deepEqual(result.roles.map(entry => entry.role), ['explorer']);
  await assert.rejects(readFile(join(cwd, '.kairo', 'roles.json'), 'utf8'), { code: 'ENOENT' });
});

// ---------- rule 3: transports are not roles ----------

test('a transport wrapper name is never a role name: not derived, not resolved, not registered, still launchable as a transport', async t => {
  assert.deepEqual([...TRANSPORT_PROVIDERS].sort(), [...WRAPPER_PROVIDERS].sort(), 'the transport registry is the one the wrappers use');
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  for (const provider of TRANSPORT_PROVIDERS) {
    const name = transportAgentName(provider);
    assert.equal(name, `kairo-${provider}`);
    assert.equal(isTransportAgentName(name), true, name);
    assert.equal(resolveAgentRole(catalog, name), null, `${name} is not a role`);
    assert.equal(agentNameToRole(catalog).byAgent.has(name), false, `${name} not in byAgent`);
    assert.equal(roleAgentName(provider), null, `a role named ${provider} gets no agent name`);
    assert.equal(evaluateAgentLaunch(name, catalog).allowed, true, `${name} still launches as a transport`);
    assert.ok(!KIT_AGENTS.some(agent => agent.name === name), `${name} is no kit role agent`);
  }
  assert.equal(isTransportAgentName('kairo-explorer'), false);
  // A user role registering a transport name as its agent does not make the transport a role.
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Data Wrangler', description: 'x', capabilities: ['coding'], agents: ['kairo-codex'] }]);
  assert.equal(resolveAgentRole(loadProjectRoleCatalog({ projectRoot: cwd }), 'kairo-codex'), null);
  // A user role that would derive a transport name is not synced to a file.
  await userRoles(cwd, [{ id: 'Codex', description: 'x', capabilities: ['coding'] }]);
  const plan = await syncPlan(cwd, { Codex: PICK });
  assert.ok(!plan.roles.some(entry => entry.role === 'Codex' && entry.path), 'no file for a role named like a transport');
});

// ---------- rule 4: the team tree launches a role through any accepted name ----------

test('resolveRoleLaunch: a role is launchable when an agent under any accepted name is installed', () => {
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  const launch = known => resolveRoleLaunch({ role: 'Explorer', catalog, known: new Set(known) });
  assert.equal(launch(['team-explorer']), 'team-explorer');
  assert.equal(launch(['kairo-explorer']), 'kairo-explorer');
  assert.equal(launch(['team-explorer', 'kairo-explorer']), 'kairo-explorer', 'the canonical name wins');
  assert.equal(launch([]), null);
  assert.equal(launch(['kairo-codex', 'kairo-claude']), null, 'a transport launches no role');
  assert.equal(launch(['explorer']), null, 'an unregistered no-prefix agent is not a Kairo name');
  assert.equal(resolveRoleLaunch({ role: 'Builder', catalog, known: new Set(['team-builder-codex']) }), 'team-builder-codex');
});

// Correction batch (verifier of 00cfb1b4d). F1: every candidate, the canonical name included, must resolve to the requested role.
test('F1: a canonical name registered to another role launches that role, never the requested one', async t => {
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Builder', agents: [{ name: 'kairo-explorer', adapterId: 'claude' }] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  assert.equal(resolveAgentRole(catalog, 'kairo-explorer'), 'Builder', 'the probe: kairo-explorer belongs to Builder');
  const known = new Set(['kairo-explorer']);
  assert.equal(resolveRoleLaunch({ role: 'Explorer', catalog, known }), null, 'Explorer is not launchable through the agent Builder owns');
  assert.equal(resolveRoleLaunch({ role: 'Builder', catalog, known }), 'kairo-explorer', 'the owner still launches through it');
  assert.equal(resolveRoleLaunch({ role: 'Explorer', catalog, known: new Set(['kairo-explorer', 'team-explorer']) }), 'team-explorer', 'another accepted name of the requested role still launches');
});

// F3: the plugin mirrors roleAgentName because it may import only its own files; the mirror is pinned here, not re-derived.
test('F3: the router plugin mirror of roleAgentName and the transport list equal the core derivation', async () => {
  const source = await readFile(new URL('../integrations/claude-code/kairo-router/hooks/register.ts', import.meta.url), 'utf8');
  const mirrored = JSON.parse(source.match(/\/\* transport-providers:start \*\/([\s\S]*?)\/\* transport-providers:end \*\//)[1]);
  assert.deepEqual([...mirrored].sort(), [...TRANSPORT_PROVIDERS].sort(), 'the plugin lists the same transports as the registry');
  const tests = await readFile(new URL('../integrations/claude-code/kairo-router/hooks/launch-denial-name.test.ts', import.meta.url), 'utf8');
  const fixtures = JSON.parse(tests.match(/\/\* role-agent-name-fixtures:start \*\/([\s\S]*?)\/\* role-agent-name-fixtures:end \*\//)[1]);
  assert.ok(fixtures.length >= 10);
  for (const [role, expected] of fixtures) assert.equal(roleAgentName(role), expected, JSON.stringify(role));
});

// F2: a registered canonical name with no installed file is not launchable; the row keeps its reason.
const presetRow = (role, roleCatalog, userAgents) => {
  const slot = (providerId, modelId) => ({ providerId, quota: { source: 's', observedAt: new Date(NOW).toISOString(), ageSeconds: 0, validity: 'fresh', available: true, windows: [] },
    access: { source: 's', identityChecked: false, models: [{ modelId, status: 'allowed', evidence: 'catalog', source: 's', observedAt: new Date(NOW).toISOString(), ageSeconds: 0, validity: 'fresh', available: true, reason: null }] } });
  const preflight = { schema: 'kairo.team-preflight/v1', mode: 'local', observedAt: new Date(NOW).toISOString(), evidenceScope: 'account', errors: [],
    providers: [slot('claude', 'claude-haiku-8-1'), slot('codex', 'gpt-c1')], catalog: { claude: {} } };
  const aa = (slug, score) => ({ slug, name: slug, creator: null, intelligenceIndex: score, codingIndex: score + 30, mathIndex: score, agenticIndex: score, gpqa: 1, hle: 1, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
  const result = composeDefaultPreset({ preflight, aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 55)], userAgents, roleCatalog });
  return result.launchability.find(row => row.role === role);
};
const NOW = Date.parse('2026-11-23T12:00:00.000Z');
test('F2: the team tree reports a role launchable only through an installed accepted-name agent', async t => {
  const cwd = await scratch(t);
  await userRoles(cwd, [{ id: 'Explorer', agents: [{ name: 'kairo-explorer', adapterId: 'claude' }] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: cwd });
  const missing = presetRow('Explorer', catalog, new Set());
  assert.equal(missing.launchable, false, 'registered but not installed');
  assert.equal(missing.launchAgent, null);
  assert.match(missing.reason, /not installed|no installed/);
  const installed = presetRow('Explorer', catalog, new Set(['kairo-explorer']));
  assert.equal(installed.launchable, true);
  assert.equal(installed.launchAgent, 'kairo-explorer');
});

// ---------- previous behavior ----------

test('previous behavior: team roles sync preview keeps its shape (create, name-conflict and skip-foreign actions, registrations)', async t => {
  const cwd = await scratch(t);
  await mkdir(join(cwd, '.claude', 'agents'), { recursive: true });
  await writeFile(join(cwd, '.claude', 'agents', 'kairo-reviewer.md'), '---\nname: kairo-reviewer\n---\nuser agent\n');
  const plan = await syncPlan(cwd, { Explorer: PICK, Reviewer: PICK });
  assert.equal(plan.ok, true);
  assert.equal(plan.applied, false);
  assert.equal(plan.roles.find(entry => entry.role === 'Explorer').action, 'create');
  const foreign = plan.roles.find(entry => entry.role === 'Reviewer');
  assert.equal(foreign.action, 'skip-foreign');
  assert.equal(foreign.agentName, 'kairo-reviewer');
  assert.ok(!plan.registrations.some(entry => entry.role === 'Reviewer'));
  assert.ok(plan.roles.some(entry => entry.action === 'no-route'), 'roles without a pick stay no-route');
  assert.ok(plan.roles.every(entry => !('content' in entry) || entry.content), 'previews still carry rendered content');
});

test('previous behavior: kit plan names every role agent kairo-<role> and keeps the hand-built parity table', async t => {
  const home = await scratch(t);
  const plan = await planClaudeKit({ homeDir: home, env: { PATH: '' } });
  const names = plan.files.filter(file => file.kind === 'agent').map(file => file.name).sort();
  assert.deepEqual(names, KIT_AGENTS.map(agent => agent.name).sort());
  assert.ok(names.includes('kairo-explorer') && names.includes('kairo-backend-builder'));
  assert.deepEqual(KIT_PARITY.find(row => row.handBuilt === 'team-explorer'), { handBuilt: 'team-explorer', kairo: 'kairo-explorer' });
  assert.equal(Object.keys(ROLE_REGISTRY).every(role => KIT_AGENTS.some(agent => agent.name === roleAgentName(role))), true, 'every role has its canonical kit agent');
  assert.equal(new Set(names).size, names.length, 'kit agent names are unique');
});

test('previous behavior: evaluateAgentLaunch keeps allowing team-* aliases and kairo-* wrappers, and blocking generic and unregistered agents', () => {
  const catalog = loadProjectRoleCatalog({ projectRoot: null });
  for (const name of ['team-builder', 'team-explorer', 'team-test-runner', 'kairo-codex', 'kairo-claude', 'kairo-opencode-go', 'claude-code-guide', 'plugin:agent']) {
    assert.equal(evaluateAgentLaunch(name, catalog).allowed, true, name);
  }
  for (const name of ['general-purpose', '', 'Explore']) assert.equal(evaluateAgentLaunch(name, catalog).allowed, false, name || '<empty>');
  const unregistered = evaluateAgentLaunch('kairo-explorer', catalog, new Set(['team-explorer']));
  assert.equal(unregistered.allowed, false);
  assert.match(unregistered.reason, /no native agent is registered for 'kairo-explorer'/);
  assert.match(unregistered.reason, /Launch team-explorer to run Explorer\./);
  assert.equal(evaluateAgentLaunch('kairo-explorer', catalog, new Set(['kairo-explorer'])).allowed, true);
});
