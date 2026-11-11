import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { fixture } from './team-route-fixture.test.js';
import { agentNameToRole, generatedAgentName, loadProjectRoleCatalog, isGentleOwnedActor } from '../src/global/intelligence/role-catalog.js';
import { slugRole } from '../src/global/hosts/render.js';
import { getHost } from '../src/global/hosts/registry.js';
import { planRoleFiles, applyRoleFiles } from '../src/global/hosts/index.js';

const rolesFile = (cwd, roles) => mkdir(join(cwd, '.kairo'), { recursive: true }).then(() => writeFile(join(cwd, '.kairo', 'roles.json'), JSON.stringify({ roles })));

test('R1 one derivation serves generation and recognition', () => {
  assert.equal(generatedAgentName('Explorer'), 'explorer');
  assert.equal(generatedAgentName('ODD Verify'), 'odd-verify');
  assert.equal(generatedAgentName(''), null);
  assert.equal(slugRole('Data Wrangler'), generatedAgentName('Data Wrangler'));
  const file = getHost('claude-code').renderRoleFile({ id: 'Data Wrangler', description: 'x' }, { adapterId: 'claude', model: 'son-a' });
  assert.equal(file.path, `.claude/agents/${generatedAgentName('Data Wrangler')}.md`);
});

test('R2 every generated name of the catalog resolves to its role; earlier claims keep precedence', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [
    { id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] },
    { id: 'Kairo Builder', description: 'Clashes with a kit alias.', capabilities: ['coding'] }
  ]);
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const { byAgent } = agentNameToRole(catalog);
  for (const id of Object.keys(catalog.registry)) {
    if (isGentleOwnedActor(id)) continue;
    const name = generatedAgentName(id);
    assert.ok(byAgent.has(name), `${id} -> ${name}`);
    if (id !== 'Kairo Builder') assert.equal(byAgent.get(name), id, name);
  }
  assert.equal(byAgent.get('explorer'), 'Explorer');
  assert.equal(byAgent.get('data-wrangler'), 'Data Wrangler');
  assert.equal(byAgent.get('kairo-builder'), 'Builder');
  assert.equal(byAgent.has('review-risk'), true);
  assert.equal(byAgent.get('review-risk'), 'review-risk');
});

test('R3 roles sync reports a role whose generated name belongs to another role and writes no file for it', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [{ id: 'Kairo Builder', description: 'Clashes with a kit alias.', capabilities: ['coding'] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const picks = { 'Kairo Builder': { adapterId: 'claude', model: 'son-a', source: 'route' }, Explorer: { adapterId: 'claude', model: 'son-a', source: 'route' } };
  const plan = await planRoleFiles({ host: 'claude-code', projectRoot: f.cwd, catalog, picks, env: {} });
  const clash = plan.roles.find(r => r.role === 'Kairo Builder');
  assert.equal(clash.action, 'name-conflict');
  assert.equal(clash.agentName, 'kairo-builder');
  assert.equal(clash.ownerRole, 'Builder');
  assert.match(clash.reason, /Kairo Builder/);
  assert.match(clash.reason, /kairo-builder/);
  assert.match(clash.reason, /Builder/);
  assert.equal(clash.path, undefined);
  assert.equal(plan.roles.find(r => r.role === 'Explorer').action, 'create');
  const applied = await applyRoleFiles({ host: 'claude-code', projectRoot: f.cwd, catalog, picks, env: {}, yes: true });
  assert.equal(applied.roles.find(r => r.role === 'Kairo Builder').action, 'name-conflict');
  assert.deepEqual((await readdir(join(f.cwd, '.claude', 'agents'))).sort(), ['explorer.md']);
  assert.match(await readFile(join(f.cwd, '.claude', 'agents', 'explorer.md'), 'utf8'), /role=explorer/);
});

test('R4 route --agent explorer answers what route --agent kairo-explorer answers', async t => {
  const f = await fixture(t);
  await f.cache();
  const generated = f.cli('--agent', 'explorer', '--host', 'claude-code');
  const kit = f.cli('--agent', 'kairo-explorer', '--host', 'claude-code');
  assert.equal(generated.status, kit.status, generated.stdout);
  const strip = text => JSON.parse(text.replaceAll('kairo-explorer', 'AGENT').replaceAll('explorer', 'AGENT'));
  assert.notEqual(JSON.parse(generated.stdout).code, 'unknown_agent');
  assert.deepEqual(strip(generated.stdout), strip(kit.stdout));
});

test('R5 names that are no role, agent, alias, kit or generated name stay unknown', async t => {
  const f = await fixture(t);
  for (const name of ['general-purpose', 'explorerx']) {
    const result = f.cli('--agent', name);
    assert.notEqual(result.status, 0, name);
    assert.equal(JSON.parse(result.stdout).code, 'unknown_agent', name);
  }
  // The CLI treats an empty --agent as absent (missing_role); the resolver itself must still refuse it.
  await assert.rejects(readTeamRoute({ agent: '', cwd: f.cwd, homeDir: f.home }), { code: 'unknown_agent' });
});

test('R6 existing names answer as before', async t => {
  const f = await fixture(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const { byAgent } = agentNameToRole(catalog);
  assert.equal(byAgent.get('kairo-explorer'), 'Explorer');
  assert.equal(byAgent.get('team-explorer'), 'Explorer');
  assert.equal(byAgent.get('Explorer'), 'Explorer');
  assert.equal(byAgent.get('review-risk'), 'review-risk');
  assert.equal(byAgent.get('jd-judge-a'), 'jd-judge-a');
  assert.equal(byAgent.has('kairo-codex'), false);
  const notRouted = JSON.parse(f.cli('--agent', 'review-risk').stdout);
  assert.equal(notRouted.decision, 'NOT_ROUTED');
  assert.equal(JSON.parse(f.cli('--agent', 'kairo-codex').stdout).code, 'unknown_agent');
});
