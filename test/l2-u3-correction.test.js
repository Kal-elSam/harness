// L2 U3 verifier correction (L11): (P1-a) the exhausted exec block is detectable by detectExhaustion and the router's CLI parser,
// (P1-b) a role never falls back to another role's agent, (P1-c) the active-roles reader gives the baseline without an approved team,
// (P2-a) a custom role is active only when the approved team names it, (P2-b) setup routes an approved custom responsibility to roles sync,
// (P2-c) the fallback reads the Claude user agent directory, not the Kairo home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { loadProjectRoleCatalog, roleAgentName } from '../src/global/intelligence/role-catalog.js';
import { BASELINE_RESPONSIBILITIES, activeResponsibilities } from '../src/global/intelligence/responsibility-registry.js';
import { planClaudeKit, summarizeClaudeKit } from '../src/global/hosts/claude-kit.js';
import { buildSetupChangePreview, changeSummary, formatChangePreview } from '../src/global/team/setup-change-preview.js';
import { readActiveRoles } from '../src/global/hosts/active-roles.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { detectExhaustion } from '../src/global/team/exhaustion.js';
import { containmentFake } from './helpers/containment-fake.mjs';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const kairoBin = join(packageRoot, 'bin/kairo.js');
const NO_WRAPPERS = { PATH: '' };
const agentNames = plan => plan.files.filter(file => file.kind === 'agent').map(file => file.name).sort();

async function scratch(t, prefix = 'l2-u3c-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function project(t, team) {
  const home = await scratch(t);
  await mkdir(join(home, '.claude'), { recursive: true });
  const root = join(home, 'project');
  await mkdir(root);
  execFileSync('git', ['init', '-q', root]);
  if (team) await writeProjectStrategy(home, root, { status: 'active', approvedAt: '2026-12-09T10:00:00Z', profileFingerprint: 'fp', projectTeam: team.map(role => ({ role })) });
  return { home, root };
}
async function userRoles(root, roles) {
  await mkdir(join(root, '.kairo'), { recursive: true });
  await writeFile(join(root, '.kairo', 'roles.json'), JSON.stringify({ roles }));
}

// ---------- team-exec exhausted run: the fallback line ----------

const prompt = 'do the task\n';
// `agentsIn` = 'home' writes the installed agents under the Kairo home (the old, wrong place); 'user' under the Claude user home.
async function execRun(t, { installed = [], agentsIn = 'home', role = 'Builder', userHome = null, roles = null } = {}) {
  const home = await scratch(t, 'l2-u3c-exec-');
  const claudeHome = userHome ?? home;
  await mkdir(join(claudeHome, '.claude', 'agents'), { recursive: true });
  const agentsDir = agentsIn === 'user' ? join(claudeHome, '.claude', 'agents') : join(home, '.claude', 'agents');
  await mkdir(agentsDir, { recursive: true });
  for (const name of installed) await writeFile(join(agentsDir, `${name}.md`), `---\nname: ${name}\n---\nbody\n`);
  if (roles) await userRoles(home, roles);
  const output = [];
  const deps = {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    ...(userHome ? { userHome } : {}),
    stdin: Readable.from([prompt]), stdout: { write: x => output.push(String(x)) }, stderr: { write: () => {} },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('partial\n'); child.stderr.end('Error: usage_limit_reached\n'); child.emit('close', 17, null); });
      return child;
    }
  };
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const previous = process.exitCode;
  try { await runTeamExecCli({ provider: 'codex', model: 'test', role }, { ...deps, readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'test' } }) }); }
  finally { process.exitCode = previous; }
  return output.join('');
}

// P1-a: the router's parser (detectExhaustion, behind `kairo team detect-exhaustion`) must still see the exhausted block when no role agent is installed.
test('P1-a: an exhausted exec with no installed role agent stays detectable by the exhaustion parser', async t => {
  for (const role of ['Builder', 'Astronomer']) {
    const out = await execRun(t, { role });
    assert.doesNotMatch(out, /fallback-unavailable/, role);
    const detected = detectExhaustion(out, { adapterId: 'codex' });
    assert.ok(detected, `${role} block: ${JSON.stringify(out)}`);
    assert.equal(detected.provider, 'codex');
  }
});

test('P1-a: the router CLI parser (kairo team detect-exhaustion) reads the exhausted block of an uninstalled role', async t => {
  const out = await execRun(t, { role: 'Builder' });
  const ran = spawnSync(process.execPath, [kairoBin, 'team', 'detect-exhaustion', '--text', out, '--adapter', 'codex'], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout)?.provider, 'codex', ran.stdout);
});

// P1-b: a role with no agent of its own never takes the agent of a different role by suffix.
test('P1-b: a role with no agent of its own is never handed another role agent by suffix', async t => {
  const out = await execRun(t, { installed: ['kairo-builder'], role: 'Database Builder' });
  assert.doesNotMatch(out, /fallback: kairo-builder/, out);
  assert.ok(detectExhaustion(out, { adapterId: 'codex' }), out);
});

test('P1-b: a registered custom role falls back to its own installed agent', async t => {
  const out = await execRun(t, { installed: ['kairo-database-builder', 'kairo-builder'], role: 'Database Builder',
    roles: [{ id: 'Database Builder', description: 'Builds databases.', capabilities: ['coding'], agents: [{ name: 'kairo-database-builder', adapterId: 'claude' }] }] });
  assert.match(out, /\nfallback: kairo-database-builder\n/, out);
});

// P2-c: the fallback reads Claude's user agent directory (the Claude user home), not the Kairo runtime home.
test('P2-c: the fallback reads the Claude user agent directory, not the Kairo home', async t => {
  const claudeHome = await scratch(t, 'l2-u3c-claude-');
  const out = await execRun(t, { installed: ['kairo-builder'], agentsIn: 'user', userHome: claudeHome });
  assert.match(out, /\nfallback: kairo-builder\n/, out);
});

// ---------- P1-c: the roles reader never leaves the gate open ----------

test('P1-c: without an approved team the active roles are the baseline only, never every role', async t => {
  const p = await project(t, null);
  const catalog = loadProjectRoleCatalog({ projectRoot: p.root });
  const active = await readActiveRoles({ homeDir: p.home, projectRoot: p.root, catalog });
  assert.deepEqual([...active].sort(), [...BASELINE_RESPONSIBILITIES].sort());
  assert.deepEqual([...(await readActiveRoles({ homeDir: p.home, projectRoot: null, catalog }))].sort(), [...BASELINE_RESPONSIBILITIES].sort());
});

// ---------- P2-a: a custom role is active only when the approved team names it ----------

test('P2-a: a custom role is not active unless the approved team names it', async t => {
  const p = await project(t, ['Explorer']);
  await userRoles(p.root, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  const catalog = loadProjectRoleCatalog({ projectRoot: p.root });
  assert.ok(!(await readActiveRoles({ homeDir: p.home, projectRoot: p.root, catalog })).includes('Data Wrangler'));
  assert.deepEqual(activeResponsibilities({ catalog, projectTeam: null }), [], 'no team: no custom role is active');
  const named = await project(t, ['Explorer', 'Data Wrangler']);
  await userRoles(named.root, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  const namedCatalog = loadProjectRoleCatalog({ projectRoot: named.root });
  assert.ok((await readActiveRoles({ homeDir: named.home, projectRoot: named.root, catalog: namedCatalog })).includes('Data Wrangler'));
});

// ---------- P2-b: setup routes an approved custom responsibility to the install path that renders it ----------

test('P2-b: setup plans an approved custom responsibility as routed to roles sync, never silently dropped', async t => {
  const p = await project(t, ['Explorer', 'Data Wrangler']);
  await userRoles(p.root, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }]);
  const plan = await planClaudeKit({ homeDir: p.home, env: NO_WRAPPERS, projectRoot: p.root });
  const routed = plan.files.find(file => file.name === 'Data Wrangler');
  assert.equal(routed?.action, 'route', JSON.stringify(routed));
  assert.match(routed.reason, /kairo team roles sync/);
  assert.equal(routed.path, null, 'a routed responsibility writes no kit file');
  assert.deepEqual(agentNames(plan), ['kairo-builder', 'kairo-deliverer', 'kairo-explorer', 'kairo-reviewer', 'kairo-technical-lead', 'kairo-test-repro-runner'].sort());
  assert.equal(roleAgentName('Data Wrangler'), 'kairo-data-wrangler');
});

// ---------- P2-b (second correction, L12): setup shows the route guidance with the exact actionable command ----------

const ROUTE_COMMAND = 'kairo team roles sync --yes';
const routeLines = text => text.split('\n').filter(line => line.includes(ROUTE_COMMAND));
const setupEnv = home => ({ ...process.env, HARNESS_HOME: home, PATH: join(home, 'no-bin') + ':/usr/bin:/bin' });
async function customProject(t) {
  const p = await project(t, ['Explorer', 'Data Wrangler', 'Lab Analyst']);
  await userRoles(p.root, [{ id: 'Data Wrangler', description: 'Cleans data.', capabilities: ['coding'] }, { id: 'Lab Analyst', description: 'Reads labs.', capabilities: ['coding'] }]);
  return p;
}

test('P2-b: the kit summary lists one guidance line per routed role with the exact command; no route entry, no extra line', async t => {
  const p = await customProject(t);
  const lines = summarizeClaudeKit(await planClaudeKit({ homeDir: p.home, env: NO_WRAPPERS, projectRoot: p.root }));
  const guidance = lines.filter(line => line.includes(ROUTE_COMMAND));
  assert.equal(guidance.length, 2, lines.join('\n'));
  assert.ok(guidance.some(line => line.includes('Data Wrangler')) && guidance.some(line => line.includes('Lab Analyst')));
  const plain = await project(t, ['Explorer']);
  const base = summarizeClaudeKit(await planClaudeKit({ homeDir: plain.home, env: NO_WRAPPERS, projectRoot: plain.root }));
  assert.equal(base.length, 2, base.join('\n'));
  assert.doesNotMatch(base.join('\n'), /roles sync/);
});

test('P2-b: kairo setup preview (--dry-run) and --confirm print the route guidance for an approved custom role', async t => {
  const p = await customProject(t);
  for (const flag of ['--dry-run', '--confirm']) {
    const ran = spawnSync(process.execPath, [kairoBin, 'setup', flag, '--agents', 'claude', '--cwd', p.root], { cwd: packageRoot, encoding: 'utf8', env: setupEnv(p.home) });
    assert.equal(ran.status, 0, ran.stderr);
    const guidance = routeLines(ran.stdout);
    assert.equal(guidance.length, 2, `${flag}: ${ran.stdout}`);
    assert.ok(guidance.some(line => line.includes('Data Wrangler')) && guidance.some(line => line.includes('Lab Analyst')), flag);
  }
  assert.equal((await readdir(join(p.home, '.claude', 'agents'))).some(name => /wrangler|analyst/.test(name)), false, 'the kit installs no custom role');
});

test('P2-b: kairo setup --yes (bootstrap) prints the route guidance too', async t => {
  const p = await customProject(t);
  const ran = spawnSync(process.execPath, [kairoBin, 'setup', '--yes', '--cwd', p.root], { cwd: packageRoot, encoding: 'utf8', env: setupEnv(p.home) });
  const guidance = routeLines(ran.stdout);
  assert.ok(guidance.some(line => line.includes('Data Wrangler')), `${ran.status} ${ran.stdout}\n${ran.stderr}`);
});

test('P2-b: the setup change preview lists each routed role with the command; without route entries it has no such line and an unchanged summary shape', async t => {
  const p = await customProject(t);
  const input = { packageRoot, packageName: '@kal-elsam/kairo-runtime', agents: ['claude'], claudeEligible: true, env: { PATH: '' } };
  const preview = await buildSetupChangePreview({ homeDir: p.home, projectRoot: p.root, ...input });
  const guidance = routeLines(formatChangePreview(preview).join('\n'));
  assert.equal(guidance.length, 2, formatChangePreview(preview).join('\n'));
  assert.ok(guidance.some(line => line.includes('Data Wrangler')) && guidance.some(line => line.includes('Lab Analyst')));
  assert.equal(preview.entries.some(entry => entry.path === null), false);
  const plain = await project(t, ['Explorer']);
  const bare = await buildSetupChangePreview({ homeDir: plain.home, projectRoot: plain.root, ...input });
  assert.equal(routeLines(formatChangePreview(bare).join('\n')).length, 0);
  assert.deepEqual(Object.keys(bare).sort(), ['counts', 'entries', 'homeDir', 'projectRoot', 'unavailable', 'unknown']);
  assert.deepEqual(Object.keys(changeSummary(bare)).sort(), ['counts', 'entries', 'unavailable', 'unknown']);
});

// ---------- P2-b (third correction, L16): JSON parity, project and host in the suggested command, no model fixed by registration ----------

const jsonReport = stdout => JSON.parse(stdout.trim().split('\n').at(-1));
const runKairo = (args, { home, cwd = packageRoot }) => spawnSync(process.execPath, [kairoBin, ...args], { cwd, encoding: 'utf8', env: setupEnv(home) });

test('P2-b third (a): setup --yes --json carries the same routed-role guidance the text output prints, with no model', async t => {
  const p = await customProject(t);
  const json = runKairo(['setup', '--yes', '--json', '--cwd', p.root], p);
  assert.equal(json.status, 0, json.stderr);
  const report = jsonReport(json.stdout);
  assert.equal(report.mode, 'run');
  assert.equal(report.routed?.length, 2, JSON.stringify(report));
  const text = runKairo(['setup', '--yes', '--cwd', p.root], p);
  const printed = routeLines(text.stdout);
  assert.deepEqual(report.routed.map(item => `${item.step}: ${item.text}`).sort(), printed.sort(), 'the JSON guidance is the printed guidance');
  assert.deepEqual(report.routed.map(item => item.role).sort(), ['Data Wrangler', 'Lab Analyst']);
  for (const item of report.routed) assert.equal(Object.keys(item).some(key => /model/i.test(key)), false, 'registration fixes no execution model');
  assert.equal(jsonReport(runKairo(['setup', '--yes', '--json', '--cwd', (await project(t, ['Explorer'])).root], p).stdout).routed, undefined, 'no routed role, no routed key');
});

test('P2-b third (a): the preview JSON report exposes the routed roles at the same key', async t => {
  const p = await customProject(t);
  const ran = runKairo(['setup', '--json', '--cwd', p.root], p);
  const report = jsonReport(ran.stdout);
  assert.equal(report.routed?.length, 2, ran.stdout);
  assert.deepEqual(report.routed, report.changes.routed);
});

test('P2-b third (b): the suggested command names the project root and the Claude Code host and runs against them', async t => {
  const p = await customProject(t);
  const other = await scratch(t, 'l2-u3c-elsewhere-');
  const ran = runKairo(['setup', '--yes', '--cwd', p.root], p);
  const line = routeLines(ran.stdout).find(entry => entry.includes('Data Wrangler'));
  const command = line.slice(line.indexOf('run: ') + 5).split(' ');
  assert.deepEqual(command.slice(0, 5), ['kairo', 'team', 'roles', 'sync', '--yes'], line);
  assert.equal(command[command.indexOf('--cwd') + 1], p.root, line);
  assert.equal(command[command.indexOf('--host') + 1], 'claude-code', line);
  // The instruction runs from another directory and resolves the named project and host, not the working directory.
  const sync = runKairo([...command.slice(1), '--json'], { home: p.home, cwd: other });
  assert.equal(sync.status, 0, sync.stderr);
  const result = JSON.parse(sync.stdout);
  assert.equal(result.projectRoot, p.root);
  assert.deepEqual(result.hosts.map(host => host.host), ['claude-code']);
  assert.equal(result.hosts[0].roles.find(role => role.role === 'Data Wrangler')?.action, 'no-route', 'with no routed seat there is no model to render, so nothing is written');
  assert.equal((await readdir(other)).length, 0, 'nothing is written in the working directory');
});

test('P2-b third (b): roles sync honors --cwd and --host, and writes the routed role file under the named project', async t => {
  const { runTeamRolesCli } = await import('../src/global/hosts/roles-cli.js');
  const p = await customProject(t);
  const logs = [];
  const readRoute = async ({ role }) => ({ decision: 'ROUTED', provider: 'claude', model: { modelId: 'claude-sonnet-5-5', adapterId: 'claude' }, role });
  const result = await runTeamRolesCli({ rolesAction: 'sync', cwd: p.root, roleHost: 'claude-code', yes: true, json: true },
    { homeDir: p.home, env: { PATH: '' }, readRoute, log: line => logs.push(line) });
  assert.equal(result.projectRoot, p.root);
  assert.deepEqual(result.hosts.map(host => host.host), ['claude-code']);
  assert.ok((await readdir(join(p.root, '.claude', 'agents'))).includes('kairo-data-wrangler.md'));
});

test('P2-b third: previous behavior holds (roles sync without --cwd and --host resolves the working directory; setup text keeps its guidance prefix)', async t => {
  const p = await customProject(t);
  const sync = runKairo(['team', 'roles', 'sync', '--json'], { home: p.home, cwd: p.root });
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(JSON.parse(sync.stdout).projectRoot, p.root);
  const lines = summarizeClaudeKit(await planClaudeKit({ homeDir: p.home, env: NO_WRAPPERS, projectRoot: p.root }));
  assert.equal(lines.filter(line => line.includes(ROUTE_COMMAND)).length, 2);
  assert.equal(lines.length, 4);
});
