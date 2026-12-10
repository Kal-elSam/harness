// L2 U3 follow-up (T3): (1) a role that is active stays plannable under its roleAgentName (legacy role agents included), (2) the kit is project-aware
// (setup registers the baseline plus the project's active responsibilities; without a project, the baseline only), (3) the context-budget doc names the
// canonical kit agents, (4) the team-exec `fallback:` line names only an installed accepted-name agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { WORK_ROLE_ALIASES, roleAgentName } from '../src/global/intelligence/role-catalog.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { planClaudeKit } from '../src/global/hosts/claude-kit.js';
import { buildSetupChangePreview } from '../src/global/team/setup-change-preview.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { containmentFake } from './helpers/containment-fake.mjs';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const kairoBin = join(packageRoot, 'bin/kairo.js');
const NO_WRAPPERS = { PATH: '' };
const BASELINE = ['kairo-builder', 'kairo-deliverer', 'kairo-explorer', 'kairo-reviewer', 'kairo-technical-lead', 'kairo-test-repro-runner'];
const agentNames = plan => plan.files.filter(file => file.kind === 'agent').map(file => file.name).sort();

async function scratch(t, prefix = 'l2-u3f-') {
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

// ---------- 1: an active role stays plannable (this rule also holds on the base commit, where every role was planned) ----------

test('every role named active is planned under its roleAgentName, legacy role agents included', async t => {
  const home = await scratch(t);
  const roles = Object.keys(ROLE_REGISTRY).filter(role => (WORK_ROLE_ALIASES[roleAgentName(role)] ?? role) === role);
  assert.ok(roles.includes('Backend Builder') && roles.includes('Debugger (fix)'), 'the legacy roles are in the probe');
  const plan = await planClaudeKit({ homeDir: home, env: NO_WRAPPERS, activeRoles: Object.keys(ROLE_REGISTRY) });
  const names = new Set(agentNames(plan));
  for (const role of roles) assert.ok(names.has(roleAgentName(role)), `${role} -> ${roleAgentName(role)}`);
});

// ---------- 2: the kit is project-aware ----------

test('the kit plan registers the baseline plus the active responsibilities of the project, and only the baseline without a project', async t => {
  const p = await project(t, ['Explorer', 'Quality Lead', 'Documenter']);
  const withProject = await planClaudeKit({ homeDir: p.home, env: NO_WRAPPERS, projectRoot: p.root });
  assert.deepEqual(agentNames(withProject), [...BASELINE, 'kairo-documenter', 'kairo-quality-lead'].sort());
  assert.deepEqual(agentNames(await planClaudeKit({ homeDir: p.home, env: NO_WRAPPERS })), [...BASELINE].sort(), 'no project: the baseline only');
  const bare = await project(t, null);
  assert.deepEqual(agentNames(await planClaudeKit({ homeDir: bare.home, env: NO_WRAPPERS, projectRoot: bare.root })), [...BASELINE].sort(), 'a project with no approved team: the baseline only');
});

test('the setup preview lists the project-aware kit agents', async t => {
  const p = await project(t, ['Quality Lead']);
  const preview = await buildSetupChangePreview({ homeDir: p.home, projectRoot: p.root, packageRoot, packageName: '@kal-elsam/kairo-runtime', agents: ['claude'], claudeEligible: true, env: { PATH: '' } });
  const kit = preview.entries.filter(entry => entry.path.startsWith(join(p.home, '.claude', 'agents'))).map(entry => entry.path.split('/').at(-1));
  assert.ok(kit.includes('kairo-quality-lead.md'));
  const none = await buildSetupChangePreview({ homeDir: p.home, projectRoot: null, packageRoot, packageName: '@kal-elsam/kairo-runtime', agents: ['claude'], claudeEligible: true, env: { PATH: '' } });
  assert.equal(none.entries.some(entry => entry.path.endsWith('kairo-quality-lead.md')), false);
  assert.ok(none.entries.some(entry => entry.path.endsWith('kairo-technical-lead.md')));
});

test('kairo setup (from the project) installs the baseline plus the active responsibilities; from outside a project, the baseline only', async t => {
  const p = await project(t, ['Quality Lead']);
  const outside = await scratch(t, 'l2-u3f-outside-');
  const run = cwd => spawnSync(process.execPath, [kairoBin, 'setup', '--confirm', '--agents', 'claude', '--cwd', cwd], {
    cwd: packageRoot, encoding: 'utf8', env: { ...process.env, HARNESS_HOME: p.home, PATH: join(p.home, 'no-bin') + ':/usr/bin:/bin' } });
  const outsideRun = run(outside);
  assert.equal(outsideRun.status, 0, outsideRun.stderr);
  assert.deepEqual((await readdir(join(p.home, '.claude', 'agents'))).sort(), BASELINE.map(name => `${name}.md`).sort());
  const inside = run(p.root);
  assert.equal(inside.status, 0, inside.stderr);
  assert.deepEqual((await readdir(join(p.home, '.claude', 'agents'))).sort(), [...BASELINE, 'kairo-quality-lead'].sort().map(name => `${name}.md`));
});

// ---------- 3: the context-budget doc ----------

test('docs/context-budget.md lists the canonical kit agents and none of the removed ones', async () => {
  const doc = await readFile(join(packageRoot, 'docs', 'context-budget.md'), 'utf8');
  assert.doesNotMatch(doc, /kit-agent-(?:description|file):kairo-(?:architect|test-runner)`/);
  for (const name of ['kairo-technical-lead', 'kairo-test-repro-runner']) assert.match(doc, new RegExp(`kit-agent-file:${name}\``));
  const fixture = JSON.parse(await readFile(join(packageRoot, 'test', 'fixtures', 'context-budget.json'), 'utf8')).components;
  for (const id of Object.keys(fixture).filter(key => key.startsWith('kit-agent-') || key === 'claude-md-block')) {
    const row = new RegExp(`\\| \`${id}\` \\| ${fixture[id].budgetBytes} \\|`);
    assert.match(doc, row, `${id} row carries the budget ${fixture[id].budgetBytes}`);
  }
});

// ---------- 4: the team-exec fallback line ----------

const prompt = 'do the task\n';
async function execWorld(t, { installed = [], role = 'Builder' } = {}) {
  const home = await scratch(t, 'l2-u3f-exec-');
  await mkdir(join(home, '.claude', 'agents'), { recursive: true });
  for (const name of installed) await writeFile(join(home, '.claude', 'agents', `${name}.md`), `---\nname: ${name}\n---\nbody\n`);
  const output = [], errors = [];
  const deps = {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    stdin: Readable.from([prompt]), stdout: { write: x => output.push(String(x)) }, stderr: { write: x => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('partial\n'); child.stderr.end('Error: usage_limit_reached\n'); child.emit('close', 17, null); });
      return child;
    }
  };
  return { home, output, errors, deps, role };
}
const execFallback = async (t, options) => {
  const w = await execWorld(t, options);
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const previous = process.exitCode;
  try { await runTeamExecCli({ provider: 'codex', model: 'test', role: w.role }, { ...w.deps, readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'test' } }) }); }
  finally { process.exitCode = previous; }
  return w.output.join('');
};

test('the exec fallback names an installed accepted-name agent of the role', async t => {
  const out = await execFallback(t, { installed: ['kairo-builder'] });
  assert.match(out, /^status: blocked\nreason: Error: usage_limit_reached\nfallback: kairo-builder\n$/);
  const legacy = await execFallback(t, { installed: ['team-builder'] });
  assert.match(legacy, /\nfallback: team-builder\n$/, 'an installed accepted legacy name is named, not the uninstalled canonical one');
});

test('the exec fallback never names an uninstalled role agent: it states it is unavailable', async t => {
  const out = await execFallback(t, { installed: ['kairo-explorer'] });
  assert.doesNotMatch(out, /\nfallback: (?!none)/);
  assert.match(out, /\nfallback: none \(no installed agent runs Builder; run kairo team roles sync to install agents\)\n$/);
  const none = await execFallback(t, { role: 'Astronomer' });
  assert.equal(none, 'status: blocked\nreason: Error: usage_limit_reached\nfallback: none (no Kairo agent is registered for this role)\n', 'an unknown role states that no agent exists');
});
