// Contract between `kairo team roles sync` (generation) and the router (recognition): the canonical agent name is kairo-<role> (L2 U2, one derivation).
// A built-in role's canonical name is always recognized (it is the kit agent); a user role's name, and the legacy no-prefix name sync generated before,
// are recognized only once sync registered them in `.kairo/roles.json`, never because a file or an agent merely has that name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from './team-route-fixture.test.js';
import { agentNameToRole, roleAgentName, legacyGeneratedAgentName, loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { getHost } from '../src/global/hosts/registry.js';
import { planRoleFiles, applyRoleFiles, retireRoleFiles } from '../src/global/hosts/index.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { buildRoutingTrace, appendRoutingTrace } from '../src/global/team/routing-trace.js';
import { readTaskAuthorship } from '../src/global/team/task-authorship.js';
import { reviewerAgentNames } from '../src/global/team/reviewer-snapshot.js';

const rolesPath = cwd => join(cwd, '.kairo', 'roles.json');
const rolesFile = (cwd, roles) => mkdir(join(cwd, '.kairo'), { recursive: true }).then(() => writeFile(rolesPath(cwd), JSON.stringify({ roles })));
const readRoles = async cwd => JSON.parse(await readFile(rolesPath(cwd), 'utf8'));
const PICK = { adapterId: 'claude', model: 'claude-haiku-1-1', source: 'route' };
const sync = (cwd, picks, extra = {}) => applyRoleFiles({ host: 'claude-code', projectRoot: cwd, catalog: loadProjectRoleCatalog({ projectRoot: cwd }), picks, env: {}, yes: true, ...extra });
const agentsOf = async (cwd, id) => (await readRoles(cwd)).roles.find(r => r.id === id)?.agents;
const without = (text, ...names) => JSON.parse(names.reduce((out, name) => out.replaceAll(name, 'AGENT'), text));
const agentFile = (cwd, name) => join(cwd, '.claude', 'agents', `${name}.md`);

test('R1 one derivation names the generated file and the registered name', () => {
  assert.equal(roleAgentName('Explorer'), 'kairo-explorer');
  assert.equal(roleAgentName('ODD Verify'), 'kairo-odd-verify');
  assert.equal(roleAgentName(''), null);
  assert.equal(legacyGeneratedAgentName('Explorer'), 'explorer');
  const file = getHost('claude-code').renderRoleFile({ id: 'Data Wrangler', description: 'x' }, PICK);
  assert.equal(file.path, `.claude/agents/${roleAgentName('Data Wrangler')}.md`);
});

test('R1 recognition accepts what it accepted before: no unconditional generated names for user roles or the legacy no-prefix names', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  const { byAgent } = agentNameToRole(loadProjectRoleCatalog({ projectRoot: f.cwd }));
  for (const name of ['explorer', 'reviewer', 'data-wrangler', 'kairo-data-wrangler']) assert.equal(byAgent.has(name), false, name);
  for (const [name, role] of [['kairo-explorer', 'Explorer'], ['team-explorer', 'Explorer'], ['Explorer', 'Explorer'], ['Data Wrangler', 'Data Wrangler'], ['kairo-reviewer', 'Reviewer']]) assert.equal(byAgent.get(name), role, name);
});

test('R2 apply registers each generated file, unchanged marked files too; the preview registers nothing', async t => {
  const f = await fixture(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const preview = await planRoleFiles({ host: 'claude-code', projectRoot: f.cwd, catalog, picks: { Explorer: PICK }, env: {} });
  assert.equal(preview.roles.find(r => r.role === 'Explorer').action, 'create');
  assert.deepEqual(await readdir(f.cwd, { recursive: true }).then(list => list.filter(name => !name.startsWith('.git'))), []);
  await sync(f.cwd, { Explorer: PICK });
  assert.deepEqual(await agentsOf(f.cwd, 'Explorer'), [{ name: 'kairo-explorer', adapterId: 'claude' }]);
  await rm(rolesPath(f.cwd));
  const again = await sync(f.cwd, { Explorer: PICK });
  assert.equal(again.roles.find(r => r.role === 'Explorer').action, 'unchanged');
  assert.deepEqual(await agentsOf(f.cwd, 'Explorer'), [{ name: 'kairo-explorer', adapterId: 'claude' }], 'an unchanged file carrying our marker is registered');
});

test('R3 a same-named file sync did not generate is kept, not registered, and a user role name stays unknown', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  await mkdir(join(f.cwd, '.claude', 'agents'), { recursive: true });
  await writeFile(agentFile(f.cwd, 'kairo-explorer'), '---\nname: kairo-explorer\n---\nuser agent\n');
  await writeFile(agentFile(f.cwd, 'kairo-data-wrangler'), '---\nname: kairo-data-wrangler\n---\n<!-- kairo-role: v1 host=claude-code role=other -->\n');
  const result = await sync(f.cwd, { Explorer: PICK, 'Data Wrangler': PICK });
  for (const role of ['Explorer', 'Data Wrangler']) {
    const entry = result.roles.find(r => r.role === role);
    assert.equal(entry.action, 'skip-foreign', role);
    assert.equal(entry.agentName, roleAgentName(role));
    assert.match(entry.reason, /foreign file/);
  }
  assert.match(await readFile(agentFile(f.cwd, 'kairo-explorer'), 'utf8'), /user agent/);
  assert.equal((await readRoles(f.cwd)).roles.find(r => r.id === 'Data Wrangler').agents, undefined, 'nothing registered for the foreign file');
  const unknown = f.cli('--agent', 'kairo-data-wrangler');
  assert.notEqual(unknown.status, 0);
  assert.equal(JSON.parse(unknown.stdout).code, 'unknown_agent');
});

test('R3 a generated name another role already owns is reported as name-conflict, no file, no registration', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [{ id: 'builder', description: 'Clashes with the kit agent of Builder.', capabilities: ['coding'] }]);
  const picks = { builder: PICK, Explorer: PICK };
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const plan = await planRoleFiles({ host: 'claude-code', projectRoot: f.cwd, catalog, picks, env: {} });
  const clash = plan.roles.find(r => r.role === 'builder');
  assert.equal(clash.action, 'name-conflict');
  assert.equal(clash.agentName, 'kairo-builder');
  assert.equal(clash.ownerRole, 'Builder');
  assert.match(clash.reason, /kairo-builder.*builder.*Builder/);
  const applied = await sync(f.cwd, picks);
  assert.equal(applied.roles.find(r => r.role === 'builder').action, 'name-conflict');
  assert.deepEqual(await readdir(join(f.cwd, '.claude', 'agents')), ['kairo-explorer.md']);
  assert.equal((await readRoles(f.cwd)).roles.find(r => r.id === 'builder').agents, undefined);
});

test('R4 a legacy registered no-prefix name keeps routing like the kit name, the trace is governed, the snapshot lists reviewer only when registered', async t => {
  const f = await fixture(t);
  await f.cache();
  const before = f.cli('--agent', 'explorer', '--host', 'claude-code');
  assert.equal(JSON.parse(before.stdout).code, 'unknown_agent');
  await rolesFile(f.cwd, [{ id: 'Explorer', agents: [{ name: 'explorer', adapterId: 'claude' }] }]);
  const generated = f.cli('--agent', 'explorer', '--host', 'claude-code');
  const kit = f.cli('--agent', 'kairo-explorer', '--host', 'claude-code');
  assert.equal(generated.status, kit.status, generated.stdout);
  assert.notEqual(JSON.parse(generated.stdout).code, 'unknown_agent');
  assert.deepEqual(without(generated.stdout, 'kairo-explorer', 'explorer'), without(kit.stdout, 'kairo-explorer', 'explorer'));
  const catalog = loadProjectRoleCatalog({ projectRoot: f.cwd });
  const trace = name => buildRoutingTrace({ agent: name, source: 'hook', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'claude', model: 'm' } }, Date.now(), undefined, catalog);
  assert.equal(trace('explorer').governance, 'governed');
  assert.equal(trace('kairo-explorer').governance, 'governed');
  assert.equal(trace('reviewer').governance, 'observable');
  const team = { projectTeam: [{ role: 'Reviewer', model: { adapterId: 'claude', modelId: 'claude-haiku-1-1' } }] };
  assert.equal(reviewerAgentNames(team, f.cwd).includes('reviewer'), false);
  await rolesFile(f.cwd, [{ id: 'Explorer', agents: [{ name: 'explorer', adapterId: 'claude' }] }, { id: 'Reviewer', agents: [{ name: 'reviewer', adapterId: 'claude' }] }]);
  assert.equal(reviewerAgentNames(team, f.cwd).includes('reviewer'), true);
  assert.equal(reviewerAgentNames(team, f.cwd).includes('kairo-reviewer'), true, 'the canonical kit name is a reviewer agent too');
});

test('R5 registration is idempotent, keeps every existing entry and creates the file in a valid shape', async t => {
  const f = await fixture(t);
  await sync(f.cwd, { Explorer: PICK });
  const created = await readFile(rolesPath(f.cwd), 'utf8');
  assert.deepEqual(loadProjectRoleCatalog({ projectRoot: f.cwd }).warnings, []);
  const again = await sync(f.cwd, { Explorer: PICK });
  assert.equal(await readFile(rolesPath(f.cwd), 'utf8'), created, 'second apply changes nothing');
  assert.equal(again.registration.applied, false);
  await rolesFile(f.cwd, [
    { id: 'Builder', agents: [{ name: 'team-builder', adapterId: 'claude' }] },
    { id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'], qualityFloor: 0.5, agents: ['wrangler'] }
  ]);
  await sync(f.cwd, { Explorer: PICK, Builder: PICK, 'Data Wrangler': PICK });
  const doc = await readRoles(f.cwd);
  // The claude slot of Builder is taken by team-builder, so the generated name joins as a provider-less alias.
  assert.deepEqual(doc.roles.find(r => r.id === 'Builder').agents, [{ name: 'team-builder', adapterId: 'claude' }, 'kairo-builder']);
  const wrangler = doc.roles.find(r => r.id === 'Data Wrangler');
  assert.equal(wrangler.qualityFloor, 0.5);
  assert.deepEqual(wrangler.capabilities, ['coding']);
  assert.deepEqual(wrangler.agents, ['wrangler', { name: 'kairo-data-wrangler', adapterId: 'claude' }]);
  assert.deepEqual(loadProjectRoleCatalog({ projectRoot: f.cwd }).warnings, []);
});

test('R5 an invalid registry is not rewritten; sync says the names could not be registered and why', async t => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, '.kairo'), { recursive: true });
  const broken = '{"roles": [{"id": "X"}]}';
  await writeFile(rolesPath(f.cwd), broken);
  const result = await sync(f.cwd, { Explorer: PICK });
  assert.equal(await readFile(rolesPath(f.cwd), 'utf8'), broken);
  assert.equal(result.registration.applied, false);
  assert.match(result.registration.reason, /roles\.json/);
  assert.deepEqual(result.registration.names, []);
  assert.match(await readFile(agentFile(f.cwd, 'kairo-explorer'), 'utf8'), /role=kairo-explorer/);
});

test('R6 retire removes the files it owns and the registrations of those names; foreign files keep theirs', async t => {
  const f = await fixture(t);
  await rolesFile(f.cwd, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  await sync(f.cwd, { 'Data Wrangler': PICK });
  assert.equal(agentNameToRole(loadProjectRoleCatalog({ projectRoot: f.cwd })).byAgent.get('kairo-data-wrangler'), 'Data Wrangler');
  // Losing the pick leaves the marked file, so the registration stays valid: the file still exists and still is ours.
  await sync(f.cwd, {});
  assert.equal(agentNameToRole(loadProjectRoleCatalog({ projectRoot: f.cwd })).byAgent.get('kairo-data-wrangler'), 'Data Wrangler');
  await retireRoleFiles({ host: 'claude-code', projectRoot: f.cwd, yes: true });
  assert.deepEqual(await readdir(join(f.cwd, '.claude')).catch(() => []), []);
  assert.equal(agentNameToRole(loadProjectRoleCatalog({ projectRoot: f.cwd })).byAgent.has('kairo-data-wrangler'), false);
  assert.deepEqual(loadProjectRoleCatalog({ projectRoot: f.cwd }).warnings, []);
});

test('R5 names that are no role, agent, alias, kit or registered name stay unknown', async t => {
  const f = await fixture(t);
  for (const name of ['general-purpose', 'explorerx']) {
    const result = f.cli('--agent', name);
    assert.notEqual(result.status, 0, name);
    assert.equal(JSON.parse(result.stdout).code, 'unknown_agent', name);
  }
  await assert.rejects(readTeamRoute({ agent: '', cwd: f.cwd, homeDir: f.home }), { code: 'unknown_agent' });
});

test('R6 existing names answer as before', async t => {
  const f = await fixture(t);
  const { byAgent } = agentNameToRole(loadProjectRoleCatalog({ projectRoot: f.cwd }));
  assert.equal(byAgent.get('kairo-explorer'), 'Explorer');
  assert.equal(byAgent.get('team-explorer'), 'Explorer');
  assert.equal(byAgent.get('Explorer'), 'Explorer');
  assert.equal(byAgent.get('review-risk'), 'review-risk');
  assert.equal(byAgent.get('jd-judge-a'), 'jd-judge-a');
  assert.equal(byAgent.has('kairo-codex'), false);
  assert.equal(JSON.parse(f.cli('--agent', 'review-risk').stdout).decision, 'NOT_ROUTED');
  assert.equal(JSON.parse(f.cli('--agent', 'kairo-codex').stdout).code, 'unknown_agent');
});

async function authorshipWorld(t, explorerFile, agent = 'explorer') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'role-contract-authorship-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const taskId = 'task-1';
  const dir = join(root, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  if (explorerFile) { await mkdir(join(root, '.claude', 'agents'), { recursive: true }); await writeFile(agentFile(root, 'explorer'), explorerFile); }
  await appendRoutingTrace(home, root, { role: 'task', agent, source: 'hook', routingDecision: { kind: 'valid' }, effectiveLaunch: { provider: 'claude', model: 'm' }, taskId, executionId: 'exec-0000-0001' });
  return { root, home, taskId, read: () => readTaskAuthorship(home, root, taskId) };
}

test('R7 a user-authored explorer.md keeps counting as a writer, with and without a later sync; a registered explorer is the Explorer role', async t => {
  const user = await authorshipWorld(t, '---\nname: explorer\n---\nwrites code\n');
  assert.deepEqual((await user.read()).excludedProviders, ['claude'], 'before any sync');
  await sync(user.root, { Explorer: PICK });
  assert.match(await readFile(agentFile(user.root, 'explorer'), 'utf8'), /writes code/);
  const after = await user.read();
  assert.deepEqual(after.excludedProviders, ['claude'], 'after a sync that kept the foreign file');
  assert.equal(after.writers.length, 1);

  const generated = await authorshipWorld(t, null, 'kairo-explorer');
  await sync(generated.root, { Explorer: PICK });
  const result = await generated.read();
  assert.deepEqual(result.excludedProviders, [], 'the marked and registered explorer is the non-writing Explorer role');
  assert.equal(result.writers.length, 0);
});
